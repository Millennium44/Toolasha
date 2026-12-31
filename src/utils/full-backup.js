/**
 * Full Database Backup/Restore
 *
 * Whole-database export/import across every IndexedDB object store the
 * script defines, unlike `settings-storage.js#exportSettings` which only
 * covers the 'settings' store. Used to back up and restore everything —
 * dungeon runs, XP history, market listings, combat stats, etc.
 */

import { serverNow } from '../core/server-clock.js';
import storage from '../core/storage.js';
import { chunkDeletionsKey, restoredTombstones, rowsHiddenInBackup } from './chunked-history.js';
import { flushPersistedRecords } from './persisted-record.js';
import { marksAfterRestore } from './session-marks.js';
import { isLiveSafeKey, isLivePullSafeKey, mergeForKey } from './sync-merge-registry.js';

const FORMAT_VERSION = 1;

/**
 * A backup saved without some records (`leftOut`). Its own number so that a build which does not know `leftOut`
 * refuses the file: it would write the carried companions of a missing record over this device's healthy ones.
 */
const INCOMPLETE_FORMAT_VERSION = 2;

/**
 * Whether a parsed backup value can contain a map of stores or record keys.
 * Values inside a record remain unrestricted, including arrays of history.
 * @param {*} value
 * @returns {boolean}
 */
function isRecordMap(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Key prefixes that are device-local in EVERY store, not just the one that
 * happens to use them today.
 *
 * `toolasha_local_` currently holds the preserved chat history
 * (`features/chat/chat-history-persistence.js`), which is every chat tab's
 * markup — whispers and private messages included. The maintainer chose to keep
 * that on disk; a backup file is the thing people paste into a Discord thread
 * when they want help, and the sync uploads to a GitHub gist, so it is kept out
 * of both.
 *
 * Scoped to every store rather than to `settings` on purpose. The chat record
 * lives in `settings` only because a new object store would mean a `dbVersion`
 * bump — a constraint that can lift, and `buildPayloadJSON('everything')` walks
 * every store `listStores()` reports. A store-scoped rule would then let the
 * same record out through the same upload without a line of it changing here.
 * The prefix means "never leaves this device" wherever it is written.
 *
 * `toolasha_sync_` is the sync's own bookkeeping: which gist, how far this
 * device has got with it, its last-exchange baseline and whether the gist
 * holds changes not applied here. True only of the machine that wrote it — a
 * backup restored on another machine, or on this one after it has synced
 * since, would hand the sync a position it never reached, and the next push
 * could overwrite the gist with a copy that never saw what was there.
 */
export const DEVICE_LOCAL_KEY_PREFIXES = ['toolasha_local_', 'toolasha_sync_'];

/**
 * Storage keys left out of every export, scoped to the store they live in.
 *
 * The guild trial diagnostic trace (`features/guild/guild-trial-trace.js`) is
 * opt-in and deliberately large — its own header comment says a full trial's
 * trace can run 10-15MB gzipped by itself, several times the rest of an
 * account's data combined — and it carries raw combat data with participant
 * names in it. It already has its own dedicated export (`exportTrace()`) for
 * when someone actually wants to share one; there is no reason for it to also
 * ride along in an ordinary backup or sync, silently inflating both past the
 * point a gist can hold. The literal prefixes are duplicated from that file
 * rather than imported from it — a feature reaching down into a util it is
 * built on is the wrong direction, so the two are kept in step by hand.
 *
 * `settings` names the device-local prefix as well, redundantly with
 * {@link DEVICE_LOCAL_KEY_PREFIXES}: it is the list `core/settings-storage.js`
 * is pinned against, and that module cannot import this one (Core loads before
 * Utils), so the store the chat record actually lives in stays named here.
 *
 * `labyrinth`'s `labyrinthTickCaptureAutosave_` is the raw tick capture's
 * autosave (`features/combat/labyrinth-tick-capture.js`) — a held capture can
 * run to several MB (8000 ticks) and is device-local recovery state for a
 * crash or a cancelled Save dialog, not history worth keeping in a backup or
 * syncing to a gist. It is also the same reasoning `trialTraceChunk_` above
 * already established for this list: large, transient, single-device.
 *
 * `combatExport`'s `guild_trial_inputs_` holds the Trial Input Capture library
 * (`features/guild/guild-trial-simulation-inputs.js`): up to eight saved
 * guild/week captures per character, each allowed up to 20 MB of opened
 * profiles and trial loadouts. Its setting promises to keep them on this
 * browser, and `combatExport` otherwise syncs whole, so one large capture
 * could push the gist past its size cap and fail every push. The capture panel
 * has its own JSON export and import for moving a capture to another device.
 *
 * `actionProgress`'s `patchChanges` is the copy of the game's own tables that
 * "What the patch changed" compares with (`features/patch-changes/patch-changes.js`):
 * about 1 MB that every device makes for itself, and an old one put back would
 * report updates its characters have read.
 *
 * `networthHistory`'s `networthMoversRepricedState` is the last reading price changes are measured from
 * (`features/networth/networth-repriced.js`). It says where this device has got to: put back beside newer day
 * records, the next reading would count again every day they already hold. A device without one starts from its
 * next reading.
 */
export const EXCLUDED_STORE_KEY_PREFIXES = {
    guildHistory: ['trialTraceManifest', 'trialTraceChunk_'],
    combatExport: ['guild_trial_inputs_'],
    labyrinth: ['labyrinthTickCaptureAutosave_'],
    actionProgress: ['patchChanges'],
    networthHistory: ['networthMoversRepricedState'],
    settings: [...DEVICE_LOCAL_KEY_PREFIXES],
};

/**
 * Records whose removals live under a companion key, scoped to their store.
 *
 * The enhancement tracker (`features/enhancement/enhancement-storage.js`) keeps
 * the ids of deleted sessions in `enhancementTracker_sessionTombstones`, and
 * every load drops a stored session whose id is there. A restore writes whole
 * keys and leaves the rest alone, so a backup made before a session was deleted
 * — or before tombstones existed at all — put the session back under the
 * sessions key while this device's tombstone went on hiding it. Restoring a
 * record therefore restores its tombstones with it (see
 * {@link reconcileRestoredTombstones}). Literal key names, duplicated from that
 * module for the same reason {@link EXCLUDED_STORE_KEY_PREFIXES} duplicates its
 * prefixes: a util does not import the features built on it.
 */
const TOMBSTONE_COMPANIONS = {
    settings: [{ record: 'enhancementTracker_sessions', tombstones: 'enhancementTracker_sessionTombstones' }],
};

/**
 * Records and deletion keys whose owners apply the deletions themselves (a restore
 * takes them back in {@link clearLogDeletionsOfRestored}) that must be latched as a pair.
 *
 * The market listing log (`features/market/estimated-listing-age.js`) records a
 * deletion as a row taken out of the log and its id added to the graves key.
 * A restore that wrote one of the two leaves the other open to this page's
 * pre-restore memory: a delete or a clear made before the reload then lands
 * half — the rows gone, the graves refused, or the reverse — and the next sync
 * brings the rows back. Latched together, the half-write is refused whole.
 * Literal names, duplicated for the same reason as {@link TOMBSTONE_COMPANIONS}.
 */
const LATCH_COMPANIONS = {
    marketListings: [{ record: 'marketListingTimestamps', tombstones: 'marketListingGraves' }],
};

/**
 * Chunked histories whose deletions are one key per character beside many record keys.
 *
 * `features/market/listing-archive.js` keeps retired market listings as
 * `marketListingArchiveRec_<charId>_<YYYY-MM>` and their deletions in
 * `marketListingArchiveRecTomb_<charId>` (written by `utils/chunked-history.js`). A tombstone buries a
 * record that matches what was deleted, so a restore that put an archived listing back while this device's
 * tombstone for it stood hid the restored row again on the next read. Restoring records therefore drops this
 * device's tombstones for the ids they hold, as {@link reconcileRestoredTombstones} does for the per-key pairs.
 * Literal names, duplicated for the same reason as {@link TOMBSTONE_COMPANIONS}.
 *
 * The archive's permanent deletion record (`marketListingArchiveGone_<charId>`) is deliberately NOT reconciled
 * here. Restoring writes the keys the backup carries and leaves the rest alone, so: a backup that carries the
 * record restores it with the months (a rollback to that point, which the next sync's union of the gist's
 * newer record hides again), and a backup without one (made before the key existed, or before any deletion)
 * leaves this device's record standing, so rows it deleted or cleared are not resurrected by an older backup.
 * To bring such rows back on purpose, import them again: an import stamps them after the deletion.
 */
const CHUNKED_TOMBSTONES = {
    marketListings: [
        {
            records: 'marketListingArchiveRec_',
            tombstones: 'marketListingArchiveRecTomb_',
            gone: 'marketListingArchiveGone_',
        },
    ],
};

/**
 * The character a chunked record key belongs to.
 * @param {string} key - `<records><charId>_<chunk>`
 * @param {string} records - The record prefix, trailing underscore included
 * @returns {string|null} The character id, or null for a key that is not one
 */
function chunkedRecordCharId(key, records) {
    if (!key.startsWith(records)) return null;
    const rest = key.slice(records.length);
    const end = rest.indexOf('_');
    return end > 0 ? rest.slice(0, end) : null;
}

/**
 * The keys to latch after one record was replaced from somewhere else (a repair from the sync gist): the record and
 * the companion it is paired with, as a restore latches them. Empty for a record whose readers fold storage under
 * memory (`liveSafe`), which takes the write and is never latched.
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @returns {Set<string>} Keys to hand `storage.finishRestore`
 */
export function latchKeysFor(storeName, key) {
    if (isLiveSafeKey(storeName, key)) return new Set();
    const latch = new Set([key]);
    const companion = latchCompanionKey(storeName, key);
    if (companion) latch.add(companion);
    return latch;
}

/**
 * The key a restore latches together with this one: its tombstone companion
 * ({@link tombstoneCompanionKey}), or the other half of a pair in
 * {@link LATCH_COMPANIONS}.
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @returns {string|null} The key to latch with it, or null when there is none
 */
function latchCompanionKey(storeName, key) {
    const companion = tombstoneCompanionKey(storeName, key);
    if (companion) return companion;
    for (const { records, tombstones } of CHUNKED_TOMBSTONES[storeName] || []) {
        const charId = chunkedRecordCharId(key, records);
        if (charId) return `${tombstones}${charId}`;
    }
    for (const { record, tombstones } of LATCH_COMPANIONS[storeName] || []) {
        if (key === record || key.startsWith(`${record}_`)) return `${tombstones}${key.slice(record.length)}`;
        if (key === tombstones || key.startsWith(`${tombstones}_`)) return `${record}${key.slice(tombstones.length)}`;
    }
    return null;
}

/**
 * The key a restore writes together with this one: a record's tombstones, or
 * the record a tombstones key belongs to. A caller that leaves keys out of a
 * restore keeps each pair whole, so the reconciling below still sees both.
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @param {{recordOnly?: boolean}} [options] - `recordOnly`: answer only for a record, null for a tombstones key
 * @returns {string|null} The companion key, or null when the key has none
 */
export function tombstoneCompanionKey(storeName, key, { recordOnly = false } = {}) {
    for (const { record, tombstones } of TOMBSTONE_COMPANIONS[storeName] || []) {
        if (key === record || key.startsWith(`${record}_`)) return `${tombstones}${key.slice(record.length)}`;
        if (key === tombstones || key.startsWith(`${tombstones}_`)) {
            return recordOnly ? null : `${record}${key.slice(tombstones.length)}`;
        }
    }
    return null;
}

/**
 * Make every restored record's tombstones agree with it: the tombstones the
 * payload carries for it, or this device's when it carries none, without the
 * ids the restored record holds. A record keyed per character
 * (`<record>_<id>`) pairs with `<tombstones>_<id>`.
 *
 * Read after the restore hold has landed the write queue, so this device's
 * tombstones are current. One that cannot be read is written empty: the
 * restored sessions showing is the point, and a tombstone only ever hides.
 * @param {string} storeName
 * @param {Record<string, *>} entries - What the restore is about to write; not mutated
 * @param {{strict?: boolean, unread?: Set<string>}} [options] - `strict`: a tombstone read that fails throws instead
 *   of being skipped or written empty; `unread`: filled with the keys written empty because their read failed;
 *   `keepThrough`: for a deletions key left out of the backup, the backup's time (see {@link deletedByBackup})
 * @returns {Promise<Record<string, *>>} `entries`, or a copy with tombstone keys set
 */
async function reconcileRestoredTombstones(storeName, entries, options = {}) {
    return reconcileChunkedTombstones(storeName, await reconcileKeyedTombstones(storeName, entries, options), options);
}

/**
 * Whether this device's deletion was made by the time of a backup that was saved without the deletions list holding
 * it: the backup knew of it, so it stands, as it would had the list been carried. For the chunked histories, where a
 * deleted row stays in its chunk under the deletion. Where a deletion takes the row out of the record (enhancement
 * sessions), a backup holding the row is one it was not deleted in, whatever this device's stamp says.
 * @param {*} at - The deletion's time, epoch ms
 * @param {number|null|undefined} through - The backup's time, or null when the list was not left out
 * @returns {boolean} True when the deletion stays
 */
function deletedByBackup(at, through) {
    return Number.isFinite(through) && Number(at) <= through;
}

/** Thrown by a `strict` reconcile when this device's tombstones for a record could not be read */
class TombstonesUnreadableError extends Error {}

/**
 * Whether a tombstone is kept whatever the restored record holds: one stamped after `keepAfter` (this device's last
 * push) is a deletion this device made since and has not pushed, which the gist's copy cannot have seen.
 * A stamp that is not a number is kept too. Always false without `keepAfter` (a pull or a restore).
 * @param {*} at - The tombstone's removal time, epoch ms
 * @param {number|null} keepAfter - Epoch ms, or null for no such rule
 * @returns {boolean} True when the tombstone stays
 */
function deletedAfter(at, keepAfter) {
    if (keepAfter === null || keepAfter === undefined) return false;
    return !(Number(at) <= keepAfter);
}

/**
 * {@link reconcileRestoredTombstones} for one record replaced from the sync gist (the Diagnostics repair), as a pull
 * reconciles it: the tombstone keys to write with the record so the ids it holds are not hidden again here, nor
 * carried back up by the next push. Strict where a pull is lenient: when this device's tombstones cannot be read the
 * answer is null, and the caller writes nothing, rather than writing them empty (a pull's keyed rule) or leaving
 * them to hide the record and go up with the next push (its chunked rule).
 *
 * A pull never lets the gist undo a deletion this device made after the last exchange: `keepMine` keeps a record
 * changed since then, and its tombstones with it. The repair cannot weigh the damaged record that way, so it keeps,
 * per id, every tombstone stamped after this device's last push (`keepAfter`): the gist has not seen it. A pull
 * can move the last exchange past such a deletion without uploading it, so the exchange is not the cutoff. A record
 * another device restored then stays hidden here (mild); this device's own unpushed deletion is never undone. With
 * no push known, every tombstone stays.
 * @param {string} storeName - Object store
 * @param {Record<string, *>} entries - What the repair is about to write; not mutated
 * @param {{keepAfter?: number}} [options] - `keepAfter`: this device's last push, epoch ms (the default, -Infinity,
 *   keeps every one)
 * @returns {Promise<{entries: Record<string, *>, read: Record<string, *>}|null>} `entries` (or a copy with
 *   tombstone keys set) and the stored value each tombstone key was built from; null when one could not be read
 */
export async function reconcileRepairedTombstones(storeName, entries, { keepAfter = -Infinity } = {}) {
    const reads = {};
    try {
        const reconciled = await reconcileRestoredTombstones(storeName, entries, { strict: true, keepAfter, reads });
        return { entries: reconciled, read: reads };
    } catch (error) {
        if (error instanceof TombstonesUnreadableError) return null;
        throw error;
    }
}

/**
 * {@link reconcileRestoredTombstones} for the chunked histories in {@link CHUNKED_TOMBSTONES}: each character's
 * tombstone map loses the ids of the records restored for that character. The map is the payload's when it
 * carries one, else this device's; a character with no map anywhere has nothing to hide a record behind.
 * @param {string} storeName
 * @param {Record<string, *>} entries - What the restore is about to write; not mutated
 * @param {{strict?: boolean}} [options] - See {@link reconcileRestoredTombstones}
 * @returns {Promise<Record<string, *>>} `entries`, or a copy with tombstone keys set
 */
async function reconcileChunkedTombstones(
    storeName,
    entries,
    { strict = false, keepAfter = null, reads = null, keepThrough = null } = {}
) {
    const rules = CHUNKED_TOMBSTONES[storeName];
    if (!rules) return entries;
    let out = entries;
    for (const { records, tombstones } of rules) {
        /** charId -> the listing ids the restored records hold */
        const restoredIds = new Map();
        for (const key of Object.keys(entries)) {
            const charId = chunkedRecordCharId(key, records);
            if (!charId || !Array.isArray(entries[key])) continue;
            if (!restoredIds.has(charId)) restoredIds.set(charId, new Set());
            for (const row of entries[key]) {
                if (row && row.id !== undefined && row.id !== null) restoredIds.get(charId).add(String(row.id));
            }
        }
        for (const [charId, ids] of restoredIds) {
            const tombKey = `${tombstones}${charId}`;
            let stones;
            let through = null;
            if (Object.hasOwn(entries, tombKey)) {
                stones = entries[tombKey];
            } else {
                const probed = typeof storage.tryGet === 'function' ? await storage.tryGet(tombKey, storeName) : null;
                // A read that failed (null) says nothing about what is stored: keep it, rather than write {} over
                // tombstones this device may hold
                if (probed === null && strict) throw new TombstonesUnreadableError(tombKey);
                if (probed === null || !probed.found) continue;
                stones = probed.value;
                through = keepThrough?.(tombKey) ?? null;
                if (reads) reads[tombKey] = probed.value;
            }
            const kept = {};
            if (stones && typeof stones === 'object' && !Array.isArray(stones)) {
                for (const [id, stone] of Object.entries(stones)) {
                    if (!ids.has(id) || deletedAfter(stone?.at, keepAfter) || deletedByBackup(stone?.at, through))
                        kept[id] = stone;
                }
            }
            if (out === entries) out = { ...entries };
            out[tombKey] = kept;
        }
    }
    return out;
}

/**
 * A backup's records with this device's deletions of them replaced by restore marks, for every chunked history
 * (net worth, loot log, alchemy sessions, task completions, the listing archive and the rest; see
 * {@link restoredTombstones}). A mark outranks the same deletion when a sync pull brings it back from the gist,
 * and a deletion made after the restore outranks the mark. A deletions key the backup carries is written as
 * carried, with the marks added. A backup restore only: a sync pull merges the two sides' deletions and must not
 * undo one.
 * @param {string} storeName - Object store
 * @param {Record<string, *>} entries - What the restore is about to write; not mutated
 * @param {function(string): (number|null)} keepThrough - See {@link restoredTombstones}
 * @returns {Promise<Record<string, *>>} `entries`, or a copy with deletions keys set
 */
async function clearDeletionsOfRestored(storeName, entries, keepThrough) {
    if (typeof storage.tryGet !== 'function') return entries;
    let out = entries;
    for (const { key, clear } of restoredTombstones(storeName, entries, keepThrough)) {
        const probed = await storage.tryGet(key, storeName);
        // A read that failed says nothing about what is stored: leave it
        const kept = probed?.found ? clear(probed.value) : null;
        if (!kept) continue;
        if (out === entries) out = { ...entries };
        out[key] = kept;
    }
    return out;
}

/** The market listing log and its deletions (`features/market/estimated-listing-age.js`) */
const LISTING_LOG = { store: 'marketListings', record: 'marketListingTimestamps_', graves: 'marketListingGraves_' };

/**
 * The dungeon run history, its deletions (`[{id, at}]`, `at` the run's own time), when it was last cleared, and the
 * runs its date repair replaced (`features/combat/dungeon-tracker-storage.js`)
 */
const RUN_LOG = {
    store: 'unifiedRuns',
    record: 'allRuns',
    deleted: 'allRunsDeleted',
    clearedAt: 'allRunsClearedAt',
    repaired: 'allRunsDateOrderRepairBackups',
};

/**
 * This device's deletions of restored market listings, taken back.
 *
 * As an import of the rows does it: a `restored` stamp naming them, which also cancels the gist's and other devices'
 * copies of the same deletions. A sync pull can put a deleted row back in the log on disk, under its deletion, until
 * the next load takes it out: so a deletion made by the time of a backup saved without the deletions stands
 * ({@link deletedByBackup}).
 * @param {*} graves - What is stored
 * @param {Array<Object>} rows - The restored log
 * @param {number|null} through - The backup's time, when it was saved without its deletions
 * @returns {Object|null} What to store, or null when nothing there hides a restored row
 */
function listingGravesWithout(graves, rows, through) {
    if (!isRecordMap(graves?.removed)) return null;
    const ids = rows
        .map((row) => String(row?.id))
        .filter((id) => Object.hasOwn(graves.removed, id) && !deletedByBackup(graves.removed[id], through));
    if (ids.length === 0) return null;
    const hidden = new Set(ids);
    // Stamped past the deletions when this clock is behind the one that made them
    const at = ids.reduce((latest, id) => Math.max(latest, Number(graves.removed[id]) || 0), Date.now());
    const stamps = Array.isArray(graves.restored)
        ? graves.restored
        : // The older shape, `{id: at}`
          Object.entries(graves.restored ?? {}).map(([id, when]) => ({ at: Number(when) || 0, ids: [Number(id)] }));
    return {
        ...graves,
        removed: Object.fromEntries(Object.entries(graves.removed).filter(([id]) => !hidden.has(id))),
        restored: [{ at, ids: [...hidden].map(Number) }, ...stamps],
    };
}

/**
 * {@link clearDeletionsOfRestored} for the two logs whose owners apply their deletions on load: a deletions key the
 * backup does not carry is stored without what would hide the restored rows. A backup restore only.
 *
 * A clear of the run history hides every run from before it. One made by the time of a backup saved without the
 * clear's record stands ({@link deletedByBackup}); any other is taken off. A run the date repair replaced stays
 * deleted: its mended copy is in the history, and the repair does not run twice. These hold on this device only: the
 * run history has no restore mark, so a gist that still lists the clear or the deletion brings it back.
 * @param {string} storeName - Object store
 * @param {Record<string, *>} entries - What the restore is about to write; not mutated
 * @param {function(string): (number|null)} keepThrough - See {@link restoredTombstones}
 * @returns {Promise<Record<string, *>>} `entries`, or a copy with deletions keys set
 */
async function clearLogDeletionsOfRestored(storeName, entries, keepThrough) {
    if (typeof storage.tryGet !== 'function') return entries;
    const added = {};
    /** What this device holds under a key the backup does not carry; undefined when nothing, or unreadable */
    const held = async (key) => {
        if (Object.hasOwn(entries, key)) return undefined;
        const probed = await storage.tryGet(key, storeName);
        return probed?.found ? probed.value : undefined;
    };
    if (storeName === LISTING_LOG.store) {
        for (const [key, rows] of Object.entries(entries)) {
            if (!key.startsWith(LISTING_LOG.record) || !Array.isArray(rows)) continue;
            const gravesKey = `${LISTING_LOG.graves}${key.slice(LISTING_LOG.record.length)}`;
            const kept = listingGravesWithout(await held(gravesKey), rows, keepThrough(gravesKey));
            if (kept) added[gravesKey] = kept;
        }
    }
    const runs = storeName === RUN_LOG.store ? entries[RUN_LOG.record] : null;
    if (Array.isArray(runs) && runs.length > 0) {
        const clearedAt = Number(await held(RUN_LOG.clearedAt));
        if (clearedAt > 0 && !deletedByBackup(clearedAt, keepThrough(RUN_LOG.clearedAt))) added[RUN_LOG.clearedAt] = 0;

        const deleted = await held(RUN_LOG.deleted);
        const repairs = Array.isArray(deleted) ? await storage.tryGet(RUN_LOG.repaired, storeName) : null;
        if (repairs) {
            const replaced = new Set((Array.isArray(repairs.value) ? repairs.value : []).map((r) => r?.original?.id));
            // An older entry is the identity alone
            const idOf = (stone) => (typeof stone === 'string' ? stone : stone?.id);
            const restored = new Set(runs.map((r) => `${r?.teamKey ?? ''}|${r?.timestamp ?? ''}|${r?.duration ?? ''}`));
            const kept = deleted.filter((stone) => !restored.has(idOf(stone)) || replaced.has(idOf(stone)));
            if (kept.length < deleted.length) added[RUN_LOG.deleted] = kept;
        }
    }
    return Object.keys(added).length > 0 ? { ...entries, ...added } : entries;
}

/**
 * {@link reconcileRestoredTombstones} for the per-key record and tombstone pairs in {@link TOMBSTONE_COMPANIONS}.
 * @param {string} storeName
 * @param {Record<string, *>} entries - What the restore is about to write; not mutated
 * @param {{strict?: boolean, merged?: boolean, restoredAt?: number|null}} [options] - See
 *   {@link reconcileRestoredTombstones}. `merged`: a sync pull's write, whose folds settled the pair already.
 *   `restoredAt`: a backup restore, and when: every deletion made until then of a record it holds is marked as undone,
 *   one made on a device this one has not heard from included
 * @returns {Promise<Record<string, *>>} `entries`, or a copy with tombstone keys set
 */
async function reconcileKeyedTombstones(
    storeName,
    entries,
    { strict = false, keepAfter = null, reads = null, unread = null, merged = false, restoredAt = null } = {}
) {
    const rules = TOMBSTONE_COMPANIONS[storeName];
    if (!rules) return entries;
    let out = entries;
    for (const { record, tombstones } of rules) {
        for (const key of Object.keys(entries)) {
            if (key !== record && !key.startsWith(`${record}_`)) continue;
            // Folded with both sides' deletions already: nothing it holds is deleted, and taking a deletion off
            // here would tell every other device that the player restored it
            if (merged && mergeForKey(storeName, key)?.companions) continue;
            const graveKey = `${tombstones}${key.slice(record.length)}`;
            let graves;
            if (Object.hasOwn(entries, graveKey)) {
                graves = entries[graveKey];
            } else {
                const probed = typeof storage.tryGet === 'function' ? await storage.tryGet(graveKey, storeName) : null;
                if (probed === null && strict) throw new TombstonesUnreadableError(graveKey);
                // Nothing stored, so nothing to hide the restored record behind
                if (probed && !probed.found && restoredAt === null) continue;
                if (probed === null) unread?.add(graveKey);
                graves = probed?.value;
                if (reads && probed) reads[graveKey] = probed.value;
            }
            const restored = entries[key] && typeof entries[key] === 'object' ? entries[key] : {};
            if (restoredAt !== null) {
                const own = Object.hasOwn(entries, graveKey) ? await storage.tryGet?.(graveKey, storeName) : null;
                if (out === entries) out = { ...entries };
                out[graveKey] = marksAfterRestore(graves, own?.found ? own.value : graves, restored, restoredAt);
                continue;
            }
            const kept = {};
            for (const [id, at] of Object.entries(graves && typeof graves === 'object' ? graves : {})) {
                if (!Object.hasOwn(restored, id) || deletedAfter(at, keepAfter)) kept[id] = at;
            }
            if (out === entries) out = { ...entries };
            out[graveKey] = kept;
        }
    }
    return out;
}

/**
 * The tombstone keys (of {@link TOMBSTONE_COMPANIONS}) a restore of `entries` may write: the ones it carries, and
 * the companions of the records it carries, which {@link reconcileKeyedTombstones} may add.
 * @param {string} storeName - Object store
 * @param {Record<string, *>} entries - What the restore is about to write
 * @returns {Set<string>} Tombstone keys
 */
function keyedTombstoneKeys(storeName, entries) {
    const keys = new Set();
    if (!TOMBSTONE_COMPANIONS[storeName]) return keys;
    for (const key of Object.keys(entries || {})) {
        const companion = tombstoneCompanionKey(storeName, key);
        if (!companion) continue;
        // A record answers its tombstones key; a tombstones key answers its record
        keys.add(tombstoneCompanionKey(storeName, key, { recordOnly: true }) ? companion : key);
    }
    return keys;
}

/**
 * What this device held of each tombstone key a restore may write, when the restore's write was decided: the
 * value the write-time fold ({@link tombstoneWriteFold}) tells what landed since from. Taken from `given` (a
 * sync pull's read of the store, made before it weighed the download) where it names the key, else read now.
 * A key whose read failed is left out: with nothing to compare against, the fold adds nothing.
 * @param {string} storeName - Object store
 * @param {Set<string>} keys - Tombstone keys
 * @param {Record<string, *>|undefined} given - Key to the value read (null or undefined: nothing was stored)
 * @returns {Promise<Map<string, Object>>} Key to the tombstones map read (empty for a key nothing held)
 */
async function readTombstoneBases(storeName, keys, given) {
    const bases = new Map();
    for (const key of keys) {
        if (given && Object.hasOwn(given, key)) {
            bases.set(key, isRecordMap(given[key]) ? given[key] : {});
            continue;
        }
        const probed = typeof storage.tryGet === 'function' ? await storage.tryGet(key, storeName) : null;
        if (!probed) continue;
        bases.set(key, probed.found && isRecordMap(probed.value) ? probed.value : {});
    }
    return bases;
}

/**
 * The fold a restore's write of a record's tombstones redoes in its own transaction.
 *
 * The restore decides the tombstones well before it writes them (a pull reads, folds and weighs every store
 * first), and the key is not one a sync merge owns, so it used to land whole: a removal another tab of this
 * browser committed in between was written over, and that tab, which drops a tombstone it has seen stored and
 * then finds missing (`features/enhancement/enhancement-storage.js`), accepted the loss. So the write reads the
 * key once more and keeps what changed there since `base`, the copy the decision was made from:
 *
 * - a tombstone added since (or stamped later than `base` has it) is kept;
 * - one taken off since (another tab's pull or gist repair clearing it) stays off, unless the restore's own copy
 *   carries a later removal of that id;
 * - then the restore's clearing is applied again, last: no id the restored record holds keeps a tombstone, so a
 *   restored session is never hidden again by what the fold kept. A removal of such an id made during the restore
 *   is lost with it, the mild side.
 *
 * A plain union would be wrong in both directions: it puts back what the restore cleared (the restored session
 * then deleted again for every device), and keeps what another tab cleared. Never throws: a fold that cannot
 * read its inputs writes the restore's copy, as the restore always did.
 * @param {{base: Object|undefined, restoredIds: Set<string>, then?: Function|null,
 *   onChanged?: (pullValue: *) => void}} options - `base`: the tombstones the decision read (undefined: unknown,
 *   nothing kept); `restoredIds`: the ids the restored record holds; `then`: a caller's fold for the key, run
 *   first; `onChanged`: told the restore's own value when the fold wrote something else
 * @returns {(stored: *, value: *) => *} A storage fold
 */
function tombstoneWriteFold({ base, restoredIds, then = null, onChanged = null }) {
    return (stored, value) => {
        const own = then ? then(stored, value) : value;
        try {
            if (!isRecordMap(own)) return own;
            let out = null;
            const edit = () => (out ??= { ...own });
            if (base) {
                const now = isRecordMap(stored) ? stored : {};
                for (const [id, at] of Object.entries(base)) {
                    if (Object.hasOwn(now, id) || !Object.hasOwn(own, id)) continue;
                    if (!(Number(own[id]) > Number(at))) delete edit()[id];
                }
                for (const [id, at] of Object.entries(now)) {
                    if (!Number.isFinite(at)) continue;
                    if (Object.hasOwn(base, id) && !(at > Number(base[id]))) continue;
                    if (Number(own[id]) >= at) continue;
                    edit()[id] = at;
                }
            }
            for (const id of restoredIds) {
                if (Object.hasOwn(out ?? own, id)) delete edit()[id];
            }
            if (out && onChanged) onChanged(own);
            return out ?? own;
        } catch (error) {
            console.error(
                '[FullBackup] Re-reading the tombstones at write time failed; writing the restored copy:',
                error
            );
            return own;
        }
    };
}

/**
 * The write-time folds for the tombstone keys a restore writes (see {@link tombstoneWriteFold}), each run after
 * any fold the caller gave for that key.
 * @param {string} storeName - Object store
 * @param {Record<string, *>} entries - What the restore writes, reconciled
 * @param {Map<string, Object>} bases - From {@link readTombstoneBases}
 * @param {Record<string, Function>|undefined} folds - The caller's folds for this store
 * @param {Map<string, *>} changed - Filled, per key, with the restore's own value when a fold wrote something else
 * @param {boolean} [merged] - A sync pull's write (see {@link reconcileKeyedTombstones})
 * @returns {Record<string, Function>|undefined} The store's folds, tombstone folds included
 */
function withTombstoneFolds(storeName, entries, bases, folds, changed, merged = false) {
    let out = folds;
    for (const key of keyedTombstoneKeys(storeName, entries)) {
        if (!Object.hasOwn(entries, key)) continue;
        // A pull's own fold of the key is redone at the write, against whatever landed since
        if (merged && mergeForKey(storeName, key)?.companions) continue;
        const record = tombstoneCompanionKey(storeName, key);
        const restored = record && isRecordMap(entries[record]) ? entries[record] : {};
        out = { ...(out || {}) };
        out[key] = tombstoneWriteFold({
            base: bases.get(key),
            restoredIds: new Set(Object.keys(restored)),
            then: typeof folds?.[key] === 'function' ? folds[key] : null,
            onChanged: (own) => changed.set(key, own),
        });
    }
    return out;
}

/**
 * Drop every key in `entries` whose store excludes it.
 * @param {string} storeName
 * @param {Record<string, *>} entries
 * @returns {Record<string, *>} `entries` itself when it has nothing to drop, otherwise a
 *   filtered copy; `entries` is never mutated
 */
export function stripExcludedKeys(storeName, entries) {
    const prefixes = [...DEVICE_LOCAL_KEY_PREFIXES, ...(EXCLUDED_STORE_KEY_PREFIXES[storeName] || [])];

    // Scanned before anything is allocated: every store now has prefixes to
    // check, and this runs one store at a time precisely so a backup never
    // holds two copies of one. A store with nothing to drop hands its own
    // object straight back.
    const keys = Object.keys(entries || {});
    if (!keys.some((key) => prefixes.some((prefix) => key.startsWith(prefix)))) return entries;

    const kept = {};
    for (const key of keys) {
        if (prefixes.some((prefix) => key.startsWith(prefix))) continue;
        kept[key] = entries[key];
    }
    return kept;
}

/**
 * List every object store name currently defined in the database.
 * @returns {Promise<Array<string>>} Store names
 */
export async function listBackupStores() {
    return storage.listStores();
}

/**
 * Refuse to call a backup made when the database connection is gone: `listStores` answers an empty list
 * then, and a file with no stores would read as a successful backup.
 * @param {Array<string>} storeNames - What `listBackupStores` answered
 * @throws {Error} When there is no connection
 */
function assertConnected(storeNames) {
    if (storeNames.length === 0 && storage.db === null) throw new Error('storage is not connected');
}

/**
 * Land every save still waiting in memory or in storage's debounce queue, so `getAll` reads it.
 *
 * `flushPersistedRecords` returns early when no record handoff is pending, so a plain `storage.set`
 * inside its 3 s debounce was never flushed and a backup taken then omitted it. A failed flush must not
 * stop the backup: the file then lacks only what could not be written, as before.
 * @returns {Promise<void>}
 */
async function landPendingWrites() {
    // A restore holds the debounce timers so its own writes land last; flushing now would write
    // the pre-restore value over what the restore just put there
    if (storage.isRestoreInProgress?.()) return;
    try {
        // A press of Back Up must not spend the three failed flushes after which a value is dropped
        await flushPersistedRecords({ countFailures: false });
        await storage.flushAll?.({ countFailures: false });
    } catch (error) {
        console.error('[FullBackup] Flushing pending saves before the backup failed:', error);
    }
}

/** A whole-store read's error that says a record is gone from disk. As in `sync-payload.js`, kept in step by hand */
const DAMAGED_READ_ERROR = /NotReadableError|underlying storage containing the requested data could not be read/i;

/**
 * Read one store for a backup, failing when the read was not complete.
 *
 * One record damaged on disk fails every whole read of its store. By sync's rule (`readWholeStore` in
 * `sync-payload.js`) only a failure that says so is read around, key by key, and only damaged records may be
 * missing from that read; an abort, a timeout or a lost connection still fails the backup. Each record left out
 * is named to the caller, which must say so: a file missing data must never pass for a whole one.
 * @param {string} storeName - Object store name
 * @param {Array<{store: string, records: number, keys: Array<string>}>} leftOut - Filled with what was left out
 * @returns {Promise<Object>} The store's rows, exclusions stripped
 * @throws {Error} Naming the store when the read failed, aborted or was cut short
 */
async function readStoreForBackup(storeName, leftOut) {
    const read = await storage.getAllChecked(storeName);
    if (read?.ok) return stripExcludedKeys(storeName, read.rows);
    const scan =
        DAMAGED_READ_ERROR.test(String(read?.error || '')) && typeof storage.readStoreKeyByKey === 'function'
            ? await storage.readStoreKeyByKey(storeName)
            : null;
    if (!scan?.ok || !isRecordMap(scan.rows) || !Array.isArray(scan.damaged)) {
        const reason = (scan && !scan.ok && scan.error) || read?.error || 'unknown error';
        throw new Error(`could not read store "${storeName}" completely (${reason})`);
    }
    // A record no backup carries is not missing from this one
    const named = Object.fromEntries(scan.damaged.map((key) => [String(key), true]));
    const keys = Object.keys(stripExcludedKeys(storeName, named));
    if (keys.length > 0) {
        console.warn(`[FullBackup] Left out of the backup, damaged on disk, in ${storeName}:`, keys.join(', '));
        leftOut.push({ store: storeName, records: keys.length, keys });
    }
    return stripExcludedKeys(storeName, scan.rows);
}

/**
 * What a backup says it was saved without, in words.
 * @param {*} leftOut - A backup's `leftOut`, or the list `exportEverythingJSON` filled
 * @returns {string} "xpHistory (2 records), settings (1 record)", or '' when nothing was left out
 */
export function leftOutText(leftOut) {
    if (!Array.isArray(leftOut)) return '';
    return leftOut
        .filter((entry) => entry?.store && entry.records > 0)
        .map((entry) => `${entry.store} (${entry.records} ${entry.records === 1 ? 'record' : 'records'})`)
        .join(', ');
}

/** Where a settings map's change stamps are kept, as in `sync-payload.js` */
const SETTING_STAMPS_PREFIX = 'settings_changedAt_';

/**
 * What each settings map has had applied once, per map (`core/settings-storage.js`): key migrations, their older
 * batch flags included, and default rewrites. Written beside a map it does not describe, one would stop the changes
 * that map still needs.
 */
const MAP_HISTORY_PREFIXES = ['settings_key_migrations_', 'settings_default_rewrites_'];

/**
 * Records whose deletions live under other keys, beyond the pairs above: for a record a backup was saved without,
 * the carried keys that would act on the copy this device holds. `per` says the key continues with the record's
 * own suffix. Literal names, duplicated for the same reason as {@link TOMBSTONE_COMPANIONS}.
 */
const ACTING_KEYS = {
    settings: [{ record: 'script_settingsMap', acting: [`${SETTING_STAMPS_PREFIX}script_settingsMap`], per: true }],
    unifiedRuns: [{ record: 'allRuns', acting: ['allRunsDeleted', 'allRunsClearedAt', 'allRunsClearKeep'] }],
};

/**
 * What a restore must leave alone because the backup was saved without some records.
 *
 * Not writing a missing record is not enough. Its deletions (or a settings map's change stamps) may be in the file,
 * and writing those over a device whose copy is healthy would hide or undo rows of a record the backup never had.
 *
 * A left-out settings map's change stamps are the exception among the records: the file has none, so stamps beside
 * a map the file does carry are the ones the restore made for it (`restampRestoredSettings`, sync). Without them the
 * next merge takes every restored setting back to the gist's copy. They cover the whole map they replace, so writing
 * them over a copy of the stamps that cannot be read loses nothing either.
 * @param {string} storeName - Object store
 * @param {*} leftOut - The payload's `leftOut`
 * @param {Record<string, *>} entries - What the payload carries for the store
 * @returns {{records: Set<string>, acting: Set<string>}} The records left out, and the carried keys that act on them
 */
function leftOutKeys(storeName, leftOut, entries) {
    const records = new Set();
    const acting = new Set();
    for (const entry of Array.isArray(leftOut) ? leftOut : []) {
        if (entry?.store !== storeName || !Array.isArray(entry.keys)) continue;
        for (const key of entry.keys) records.add(String(key));
    }
    for (const key of records) {
        for (const { record, tombstones } of [
            ...(TOMBSTONE_COMPANIONS[storeName] || []),
            ...(LATCH_COMPANIONS[storeName] || []),
        ]) {
            if (key === record || key.startsWith(`${record}_`)) acting.add(`${tombstones}${key.slice(record.length)}`);
        }
        for (const { records: prefix, tombstones, gone } of CHUNKED_TOMBSTONES[storeName] || []) {
            const charId = chunkedRecordCharId(key, prefix);
            if (charId) acting.add(`${tombstones}${charId}`).add(`${gone}${charId}`);
        }
        const deletions = chunkDeletionsKey(storeName, key);
        if (deletions) acting.add(deletions);
        for (const { record, acting: names, per } of ACTING_KEYS[storeName] || []) {
            if (per ? !key.startsWith(record) : key !== record) continue;
            for (const name of names) acting.add(per ? `${name}${key.slice(record.length)}` : name);
        }
    }
    if (storeName === 'settings') {
        for (const key of records) {
            const map = key.startsWith(SETTING_STAMPS_PREFIX) ? key.slice(SETTING_STAMPS_PREFIX.length) : null;
            if (map && !records.has(map) && Object.hasOwn(entries || {}, map)) records.delete(key);
        }
        const maps = [...records].filter((key) => key.startsWith('script_settingsMap'));
        for (const key of maps.length > 0 ? Object.keys(entries || {}) : []) {
            if (!MAP_HISTORY_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
            if (maps.some((map) => key.endsWith(`_${map}`))) acting.add(key);
        }
    }
    return { records, acting };
}

/**
 * A backup's records without the rows its own deletions hid when it was made, where those deletions stay out of the
 * restore ({@link leftOutKeys}): one chunk of a chunked history was left out, and the others may still hold rows
 * deleted while it could not be read. A chunk with nothing else in it stays out too, so this device keeps its own.
 *
 * The archive's permanent record hides a row stamped no later than its clear, or than the row's own deletion, as
 * `isGone` in `features/market/listing-archive.js` has it.
 * @param {string} storeName - Object store
 * @param {Record<string, *>} entries - What the backup carries; not mutated
 * @param {Set<string>} acting - The deletions keys left out of the restore
 * @param {number|null} savedAt - When the backup was made, epoch ms, or null when it does not say
 * @returns {Record<string, *>} `entries` itself when nothing in it was hidden
 */
function withoutHiddenRows(storeName, entries, acting, savedAt) {
    if (![...acting].some((key) => Object.hasOwn(entries, key))) return entries;
    const hidden = rowsHiddenInBackup(storeName, entries, acting, savedAt);
    for (const { records, gone } of CHUNKED_TOMBSTONES[storeName] || []) {
        for (const [key, rows] of Object.entries(entries)) {
            const goneKey = `${gone}${chunkedRecordCharId(key, records)}`;
            if (!Array.isArray(rows) || !acting.has(goneKey) || !isRecordMap(entries[goneKey])) continue;
            const { clearedAt, removed } = entries[goneKey];
            for (const row of rows) {
                const stamp = Math.max(Number(row?.archivedAt) || 0, Number(row?.importedAt) || 0);
                const at = Math.max(Number(clearedAt) || 0, Number(removed?.[String(row?.id)]) || 0);
                if (at > 0 && stamp <= at) hidden.add(row);
            }
        }
    }
    if (hidden.size === 0) return entries;
    const out = {};
    for (const [key, value] of Object.entries(entries)) {
        const kept = Array.isArray(value) ? value.filter((row) => !hidden.has(row)) : value;
        if (!Array.isArray(value) || kept.length === value.length) out[key] = value;
        else if (kept.length > 0) out[key] = kept;
    }
    return out;
}

/**
 * `entries` without some keys.
 * @param {Record<string, *>} entries - Not mutated
 * @param {...Set<string>} sets - Keys to leave out
 * @returns {Record<string, *>} `entries` itself when it holds none of them
 */
function withoutKeys(entries, ...sets) {
    const drops = (key) => sets.some((set) => set.has(key));
    if (!Object.keys(entries || {}).some(drops)) return entries;
    return Object.fromEntries(Object.entries(entries).filter(([key]) => !drops(key)));
}

/**
 * Export the whole database as JSON text, one store at a time.
 *
 * The object form held every store's values live at once and then handed the
 * lot to `JSON.stringify`, so peak memory was the entire database as objects
 * plus the entire database as a string — on an account with a year of history
 * that is where a backup runs out of room and the tab dies. Here each store is
 * read, serialized, and released before the next is read, so what is held is
 * the finished text plus one store.
 *
 * A record damaged on disk is left out and named at the end of the file (`leftOut`, absent from a whole backup)
 * and in `leftOut` here; the caller tells the player.
 *
 * @param {{leftOut?: Array<{store: string, records: number, keys: Array<string>}>}} [report] - `leftOut`: filled
 *   with what the file was saved without
 * @returns {Promise<string>} The backup file's contents
 */
export async function exportEverythingJSON({ leftOut = [] } = {}) {
    // A record holding its newest changes in memory for a delayed write lands them first
    await landPendingWrites();
    const storeNames = await listBackupStores();
    assertConnected(storeNames);

    const parts = [
        `{"formatVersion":${FORMAT_VERSION},`,
        `"exportedAt":${JSON.stringify(new Date().toISOString())},`,
        '"stores":{',
    ];

    let first = true;
    for (const storeName of storeNames) {
        const entries = await readStoreForBackup(storeName, leftOut);
        parts.push(`${first ? '' : ','}${JSON.stringify(storeName)}:${JSON.stringify(entries)}`);
        first = false;
    }

    // Known only now that every store has been read
    if (leftOut.length > 0) parts[0] = `{"formatVersion":${INCOMPLETE_FORMAT_VERSION},`;
    parts.push(leftOut.length > 0 ? `},"leftOut":${JSON.stringify(leftOut)}}` : '}}');
    return parts.join('');
}

/**
 * Export every key/value pair from every object store in the database.
 *
 * The object form, for callers that want to inspect the payload rather than
 * write it to a file. Anything writing it to a file should prefer
 * `exportEverythingJSON()`, which never materializes both forms at once.
 * @returns {Promise<{formatVersion: number, exportedAt: string, stores: Record<string, Record<string, *>>,
 *   leftOut?: Array<{store: string, records: number, keys: Array<string>}>}>}
 *   Backup payload; `leftOut` only when damaged records could not be saved in it
 */
export async function exportEverything() {
    await landPendingWrites();
    const storeNames = await listBackupStores();
    assertConnected(storeNames);
    const stores = {};
    const leftOut = [];

    for (const storeName of storeNames) {
        stores[storeName] = await readStoreForBackup(storeName, leftOut);
    }

    return {
        formatVersion: leftOut.length > 0 ? INCOMPLETE_FORMAT_VERSION : FORMAT_VERSION,
        exportedAt: new Date().toISOString(),
        stores,
        ...(leftOut.length > 0 ? { leftOut } : {}),
    };
}

/**
 * Repairs that run once over a stored record, then leave a marker beside it: store → the record's key and its
 * marker's, a match in the first (a character id) carried into the second. The keys are repeated from
 * `features/combat/dungeon-tracker-storage.js` and `features/networth/networth-history.js`, which a module of utils
 * cannot import; their restore tests pin them.
 *
 * Only repairs that change nothing on data they already ran over belong here. The leaderboard's `playerXPLegacyPurged`
 * does not: its purge also matches series that are real today.
 */
const ONE_TIME_REPAIRS = {
    unifiedRuns: [{ record: /^allRuns$/, marker: 'allRunsDateOrderRepairedAt' }],
    networthHistory: [{ record: /^networthSeries_(.+)_\d{4}-\d{2}$/, marker: 'networthMarkerRepair_$1' }],
};

/**
 * Set before a backup restore writes its first store and cleared once its caller has recorded it for sync and said
 * what failed, so a page that closed in between is known at the next start. `toolasha_local_` keeps it on this device:
 * out of every backup, export and sync.
 */
export const UNFINISHED_RESTORE_KEY = 'toolasha_local_unfinishedRestore';

/**
 * Held by the tab running a restore, so another tab starting meanwhile does not take its marker for a leftover. The
 * same name as in `core/restore-tabs.js`
 */
const RESTORE_LOCK = 'toolasha-full-restore';

/** How long a restore waits for the lock: a starting tab holds it for one read, another restore for much longer */
const RESTORE_LOCK_WAIT_MS = 5000;

/** @returns {LockManager|null} The page's locks, or null where there are none */
function pageLocks() {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
    return typeof locks?.request === 'function' ? locks : null;
}

/**
 * Run a restore holding {@link RESTORE_LOCK}. Waited for rather than asked for once: another tab holds it for a
 * moment while it starts. Still taken after {@link RESTORE_LOCK_WAIT_MS}, another tab is restoring, has its
 * failure message open, or is starting on storage that does not answer. Two restores at once would leave a mix of
 * both backups, so this one stops before it writes anything. A browser that has no locks, or refuses one, restores
 * without.
 * @param {() => Promise<*>} run - The restore
 * @returns {Promise<*>} Its result
 * @throws {Error} When another tab holds the lock
 */
async function holdingRestoreLock(run) {
    let started = null;
    const start = () => (started ??= run());
    const patience = new AbortController();
    const timer = setTimeout(() => patience.abort(), RESTORE_LOCK_WAIT_MS);
    try {
        await pageLocks()?.request(RESTORE_LOCK, { signal: patience.signal }, () => {
            clearTimeout(timer);
            return start();
        });
    } catch (error) {
        if (!started && patience.signal.aborted) {
            throw new Error(
                'another tab is busy with your saved data. Nothing was changed. Close the other game tabs, or let ' +
                    'them finish, then try again.',
                { cause: error }
            );
        }
        // The restore's own failure is thrown below; anything else is the lock's, and the restore goes on without it
        if (!started) console.warn('[FullBackup] Restoring without a lock:', error);
    } finally {
        clearTimeout(timer);
    }
    return start();
}

/**
 * The marker a restore left when its page closed before the last store was written.
 * @param {{wait?: boolean}} [options] - `wait`: wait out a restore running in another tab rather than answer `busy`
 * @returns {Promise<{busy: boolean, marker: {id: string, at: number, exportedAt: string|null}|null}>} `busy` when
 *   another tab is restoring now
 */
export async function unfinishedRestore({ wait = false } = {}) {
    const read = async () => {
        const probed = await storage.tryGet(UNFINISHED_RESTORE_KEY, 'settings');
        return { busy: false, marker: probed?.found && isRecordMap(probed.value) ? probed.value : null };
    };
    const locks = pageLocks();
    if (!locks) return read();
    try {
        return await locks.request(RESTORE_LOCK, { ifAvailable: !wait }, (lock) =>
            lock ? read() : { busy: true, marker: null }
        );
    } catch (error) {
        console.warn('[FullBackup] Looking for an unfinished restore without a lock:', error);
        return read();
    }
}

/**
 * Take a restore's marker away: the restore finished, or the player asked not to be told again.
 *
 * Checked and deleted in one transaction, so a restore starting in another tab keeps the marker it just wrote. One
 * that cannot be read stays.
 * @param {string} id - The marker's own id; another restore's is left alone
 * @returns {Promise<void>}
 */
export async function clearUnfinishedRestore(id) {
    try {
        const clear = (stored) => (stored === undefined || stored?.id === id ? storage.FOLD_DELETE : stored);
        const settled = await storage.putAll(
            'settings',
            { [UNFINISHED_RESTORE_KEY]: null },
            { bypassRestoreLatch: true, folds: { [UNFINISHED_RESTORE_KEY]: clear }, strictFolds: true }
        );
        if (settled !== 1) console.warn('[FullBackup] The restore marker could not be cleared');
    } catch (error) {
        console.warn('[FullBackup] The restore marker could not be cleared:', error);
    }
}

/**
 * Write a restore's marker.
 *
 * One that cannot be written does not stop the restore: the player is still told how it ended, unless the page
 * closes first.
 * @param {Object} payload - The backup
 * @returns {Promise<{id: string, followsUnfinished: boolean}|null>} The marker, and whether an earlier restore's was
 *   still there; null when it was not written
 */
async function markRestoreStarted(payload) {
    const at = Date.now();
    const id = `${at}-${Math.random().toString(36).slice(2)}`;
    const exportedAt = typeof payload.exportedAt === 'string' ? payload.exportedAt : null;
    const earlier = await storage.tryGet(UNFINISHED_RESTORE_KEY, 'settings');
    const written = await storage.putAll(
        'settings',
        { [UNFINISHED_RESTORE_KEY]: { id, at, exportedAt } },
        { bypassRestoreLatch: true }
    );
    if (written === 1) return { id, followsUnfinished: earlier?.found === true };
    console.warn('[FullBackup] The restore marker could not be written; restoring without it');
    return null;
}

/**
 * Restore key/value pairs from a previously exported backup payload.
 *
 * Writes go through `storage.putAll()` (one transaction per store, no
 * debouncing) rather than `storage.set()`, since importing hundreds of keys
 * through the debounced path would mean hundreds of pending per-key timers.
 * @param {{formatVersion: number, stores: Record<string, Record<string, *>>}} payload - Backup payload,
 *   as produced by `exportEverything()`
 * @param {{storeNames?: Array<string>, liveSafeMerge?: boolean,
 *   folds?: Record<string, Record<string, Function>>}} [options] - Restore options
 * @param {Array<string>} [options.storeNames] - Restrict restore to these store names.
 *   Defaults to every store present in the payload.
 * @param {boolean} [options.liveSafeMerge] - The payload is a sync pull's merge, so records
 *   registered live-safe are written without being latched. A backup restore leaves this off
 *   and latches everything it wrote.
 * @param {Record<string, Record<string, Function>>} [options.folds] - Per store, keys whose write reads the
 *   stored copy in its own transaction and writes `fold(stored, value)` (see `storage.set`'s `fold`): a sync
 *   pull's folds, redone against a save that landed after the pull read its base, a base it read as absent included
 * @param {boolean} [options.strictFolds] - Sync only: abort a store on fold failure and report committed values
 *   (a tombstone key's as the restore wrote it, without what another tab added under it; see tombstoneWriteFold)
 * @param {Record<string, Record<string, *>>} [options.tombstoneBase] - Per store, this device's tombstone keys as
 *   the caller read them when it decided the write (a sync pull's read before weighing): what the write-time fold
 *   keeps changes made since from. A key not named is read when the restore starts
 * @param {boolean} [options.markUnfinished] - A player's restore: leave {@link UNFINISHED_RESTORE_KEY} in place until
 *   the last store is written and `beforeDone` has returned. A sync pull leaves this off
 * @param {function(Object): Promise<void>} [options.beforeDone] - With `markUnfinished`: given the result, does what
 *   the restore is not finished without (recording it for sync, saying what failed). If it throws, the marker stays
 * @returns {Promise<{restored: Record<string, number>, expected: Record<string, number>,
 *   failed: Array<{store: string, expected: number, written: number, unsettled?: boolean}>, complete: boolean,
 *   skipped: Array<{store: string, entries: number}>}>}
 *   What landed, what was meant to, and whether every store wrote its full count. A failed store is `unsettled` when
 *   a player's restore gave up waiting for it: it may still land, and its keys refuse saves until a reload. `skipped` names the stores
 *   holding data that this build's database does not have; they do not make `complete` false, so a caller that
 *   tells the player what a restore did says them too
 */
export async function importEverything(payload, options = {}) {
    if (!options.markUnfinished) return importStores(payload, options);
    return holdingRestoreLock(async () => {
        const mark = { id: null };
        const result = await importStores(payload, options, mark);
        await options.beforeDone?.(result);
        if (mark.id) await clearUnfinishedRestore(mark.id);
        return result;
    });
}

/**
 * The markers of one-time repairs a backup's records still need: it holds the records and not the marker, so it was
 * made before the repair. This device's own marker, left standing, would keep the repair from ever running on them.
 * @param {string} storeName - Object store
 * @param {Record<string, *>} entries - What the restore writes for the store
 * @param {Set<string>} leftOut - Records the backup was saved without; a marker among them did exist
 * @returns {Array<string>} The marker keys to delete with the write
 */
function outdatedRepairMarkers(storeName, entries, leftOut) {
    const markers = new Set();
    for (const { record, marker } of ONE_TIME_REPAIRS[storeName] ?? []) {
        for (const key of Object.keys(entries)) if (record.test(key)) markers.add(key.replace(record, marker));
    }
    return [...markers].filter((marker) => !Object.hasOwn(entries, marker) && !leftOut.has(marker));
}

/**
 * {@link importEverything}'s body.
 * @param {Object} payload - Backup payload
 * @param {Object} options - Restore options
 * @param {{id: string|null}} [mark] - Given the marker's id; a restore that throws before changing anything clears it
 * @returns {Promise<Object>} As {@link importEverything}
 */
async function importStores(payload, options, mark = { id: null }) {
    if (![FORMAT_VERSION, INCOMPLETE_FORMAT_VERSION].includes(payload?.formatVersion)) {
        throw new Error(
            `[FullBackup] Unsupported or missing formatVersion (expected ${FORMAT_VERSION} or ${INCOMPLETE_FORMAT_VERSION})`
        );
    }

    const payloadStores = payload.stores;
    if (!isRecordMap(payloadStores)) {
        throw new Error('[FullBackup] Invalid stores: expected an object mapping store names to records');
    }
    const targetStoreNames = options.storeNames ?? Object.keys(payloadStores);

    const availableStores = await listBackupStores();
    // Without a connection every store would read as unknown, and a restore that wrote nothing as a finished one
    assertConnected(availableStores);
    const availableStoreSet = new Set(availableStores);

    // Validate the entire selection before writing its first store. A broken
    // later store must not leave the earlier ones overwritten, and strings or
    // arrays must not be mistaken for maps of numeric record keys. Unknown and
    // unselected stores are not imported, so their contents do not block this
    // device's restore.
    for (const storeName of targetStoreNames) {
        if (!Object.prototype.hasOwnProperty.call(payloadStores, storeName) || !availableStoreSet.has(storeName)) {
            continue;
        }
        if (!isRecordMap(payloadStores[storeName])) {
            throw new Error(`[FullBackup] Invalid records for store ${storeName}: expected an object`);
        }
    }

    const restored = {};
    const expected = {};
    /** store -> keys this restore wrote, tombstone companions the reconciliation added included */
    const writtenKeys = {};
    const failed = [];
    const skipped = [];
    const foldFailed = [];
    const writtenValues = {};
    /** store -> keys the restore actually wrote (and their tombstone companions), for the per-key latch */
    const written = new Map();
    let marker = null;
    /** The other open tabs, told of a player's restore */
    let others = null;
    /** Whether a store's write was asked for, and whether the last one's answer is in */
    let touched = false;
    let reachedEnd = false;

    // Land everything already queued before the restore overwrites it: a
    // debounced write that fires afterwards is the pre-restore value going
    // straight back on top of the restored one. From here until endRestore,
    // timers that fire hold their write instead — the latch below only goes up
    // after every store is written, and a 3-second debounce can fire inside a
    // multi-store restore.
    try {
        await storage.beginRestore?.();
        if (options.markUnfinished) {
            marker = await markRestoreStarted(payload);
            mark.id = marker?.id ?? null;
            others = await storage.restoreTabs?.announce(
                targetStoreNames.filter((name) => Object.hasOwn(payloadStores, name) && availableStoreSet.has(name))
            );
        }

        for (const storeName of targetStoreNames) {
            if (!Object.prototype.hasOwnProperty.call(payloadStores, storeName)) {
                continue;
            }

            if (!availableStoreSet.has(storeName)) {
                console.warn(`[FullBackup] Skipping unknown store in backup payload: ${storeName}`);
                const entries = Object.keys(payloadStores[storeName] ?? {}).length;
                if (entries > 0) skipped.push({ store: storeName, entries });
                continue;
            }

            // Excluded on export (below) and just as much on import: an old
            // build's payload, or one from before a key was added to the
            // exclusion list, can still carry one of these, and writing it here
            // would plant it on this device exactly as if it had been recorded
            // locally.
            // Nor a record the backup was saved without, or a carried key that would act on this device's copy of it
            const untouched = leftOutKeys(storeName, payload.leftOut, payloadStores[storeName]);
            const savedAt = Date.parse(payload.exportedAt);
            const stripped = withoutKeys(
                withoutHiddenRows(
                    storeName,
                    stripExcludedKeys(storeName, payloadStores[storeName]),
                    untouched.acting,
                    Number.isFinite(savedAt) ? savedAt : null
                ),
                untouched.records,
                untouched.acting
            );
            // Before the reconcile reads them: the copy a tombstone landing since is told apart from
            const tombstoneBases = await readTombstoneBases(
                storeName,
                keyedTombstoneKeys(storeName, stripped),
                options.tombstoneBase?.[storeName]
            );
            /** For a deletions key the backup was saved without: the time by which it knew this device's deletions */
            const keepThrough = (key) => (untouched.records.has(key) && Number.isFinite(savedAt) ? savedAt : null);
            /** Deletions keys the reconciling wrote empty, this device's own copy being unreadable */
            const unread = new Set();
            const reconciled = await reconcileRestoredTombstones(storeName, stripped, {
                unread,
                keepThrough,
                merged: options.liveSafeMerge === true,
                restoredAt: options.liveSafeMerge ? null : serverNow(),
            });
            // One of those that the backup was also saved without stays as it is on disk. One this device could read
            // is written, less the restored rows: left standing it would go on hiding them
            const entries = withoutKeys(
                options.liveSafeMerge
                    ? reconciled
                    : await clearLogDeletionsOfRestored(
                          storeName,
                          await clearDeletionsOfRestored(storeName, reconciled, keepThrough),
                          keepThrough
                      ),
                new Set([...unread].filter((key) => untouched.records.has(key)))
            );
            /** The keys the backup restores; an outdated marker is deleted beside them and is not one of them */
            const restoredKeys = Object.keys(entries);
            const outdated = options.markUnfinished ? outdatedRepairMarkers(storeName, entries, untouched.records) : [];
            const writes = outdated.length
                ? { ...entries, ...Object.fromEntries(outdated.map((marker) => [marker, null])) }
                : entries;
            const want = restoredKeys.length;
            // The restore is the one writer the latch is not protecting against
            // — it is what the latch is protecting. A second pull in the same
            // session would otherwise be refused by the first one's latch.
            /** Tombstone keys a write-time fold changed, to the value the restore itself meant to write */
            const tombstonesChanged = new Map();
            let folds = withTombstoneFolds(
                storeName,
                entries,
                tombstoneBases,
                options.folds?.[storeName],
                tombstonesChanged,
                options.liveSafeMerge === true
            );
            for (const marker of outdated) folds = { ...folds, [marker]: () => storage.FOLD_DELETE };
            const writeReport = options.strictFolds ? { values: {}, failedFolds: [] } : null;
            const latch = new Set();
            for (const key of Object.keys(writes)) {
                // A record whose readers fold storage under memory takes the write and is not latched
                // Only a sync pull's merge may leave it writable: a backup restore is a rollback,
                // and an unlatched record would fold the pre-restore memory straight back in
                if (options.liveSafeMerge && isLivePullSafeKey(storeName, key)) continue;
                latch.add(key);
                // A record and its tombstones are one unit: latching only one
                // lets a pre-restore write to the other undo the pairing
                const companion = latchCompanionKey(storeName, key);
                if (companion) latch.add(companion);
            }
            touched = true;
            // Before the store is written, so a page that hears nothing learns of it even if this one dies meanwhile
            if (latch.size > 0) await others?.writing(storeName, latch);
            // A player's restore only: a save that lands during a sync pull is a newer edit, not one to refuse
            const letGo = options.markUnfinished ? storage.holdWrites?.(new Map([[storeName, latch]])) : null;
            let count = 0;
            let noted;
            const attempt = {};
            try {
                count = await storage.putAll(storeName, writes, {
                    bypassRestoreLatch: true,
                    ...(folds ? { folds } : {}),
                    ...(writeReport ? { strictFolds: true, writeReport } : {}),
                    ...(options.markUnfinished ? { attempt } : {}),
                });
                // One transaction, so all or nothing: the markers land with the records they go with
                count = Math.max(0, count - outdated.length);
                // Latched here and not only after the last store: until then a save from this page's memory would
                // land over what was just restored. A write given up on as too slow can still land, and a save made
                // now is ordered behind it, so its keys are latched here and in the other tabs too. If it never
                // lands, saves of those keys are refused until the reload the player is asked for
                if (options.markUnfinished && (count === want || attempt.unsettled) && latch.size > 0) {
                    storage.finishRestore?.(new Map([[storeName, latch]]));
                    noted = others?.landed(storeName, latch);
                }
            } finally {
                letGo?.();
            }
            await noted;
            restored[storeName] = count;
            expected[storeName] = want;
            writtenKeys[storeName] = count === want ? restoredKeys : [];
            if (writeReport) {
                // What the pull wrote, not what another tab added under it: the pull's fingerprint then differs
                // from this device's next rebuild, so the tombstone kept here reads as this device's own change and
                // goes up with the next push rather than being taken for part of what the gist already holds
                for (const [key, own] of tombstonesChanged) {
                    if (Object.hasOwn(writeReport.values, key)) writeReport.values[key] = own;
                }
                // A timed-out write has an uncertain outcome; do not claim its later completion here.
                writtenValues[storeName] = count === want ? writeReport.values : {};
                for (const key of writeReport.failedFolds) foldFailed.push({ store: storeName, key });
            }
            // A key left open because this page held nothing of it may be one it holds by now: a character switch
            // during the write can have read that character's records before it landed
            if (options.liveSafeMerge) {
                for (const key of Object.keys(writes)) if (!isLivePullSafeKey(storeName, key)) latch.add(key);
            }

            // One key the store refuses aborts the whole transaction and takes
            // every healthy key with it, so a shortfall is not "most of it
            // landed" — it is usually "none of this store landed". Saying so is
            // what stops a caller recording the restore as done.
            if (count !== want) {
                console.error(
                    `[FullBackup] Store ${storeName} restored ${count} of ${want} keys — the rest did not land`
                );
                failed.push({
                    store: storeName,
                    expected: want,
                    written: count,
                    ...(attempt.unsettled ? { unsettled: true } : {}),
                });
            } else if (latch.size > 0) written.set(storeName, latch);
        }
        reachedEnd = true;
    } finally {
        try {
            // Protect completed stores even if a later store threw. Otherwise
            // endRestore flushes queued pre-restore values straight over them.
            // A store that wrote nothing has nothing restored to protect. A player's restore
            // latched each store as it landed.
            if (written.size > 0 && !options.markUnfinished) storage.finishRestore?.(written);
            // Failed with nothing changed: nothing was cut short, unless an earlier restore was
            if (marker && !reachedEnd && !touched && !marker.followsUnfinished) {
                await clearUnfinishedRestore(marker.id);
            }
        } finally {
            // Always release the holds, the other tabs' and one of a failed beginRestore flush.
            try {
                await others?.end();
            } finally {
                await storage.endRestore?.();
            }
        }
    }

    // How many keys now refuse writes until a reload; a restore that latched none asks for none
    let latched = 0;
    /** The keys that latched, for the pull summary's report */
    const latchedKeys = [];
    for (const [storeName, keys] of written) {
        latched += keys.size;
        for (const key of keys) latchedKeys.push({ store: storeName, key });
    }
    return {
        restored,
        expected,
        failed,
        complete: failed.length === 0,
        skipped,
        writtenKeys,
        latched,
        latchedKeys,
        ...(options.strictFolds ? { foldFailed, writtenValues } : {}),
    };
}

export default {
    listBackupStores,
    exportEverything,
    exportEverythingJSON,
    importEverything,
};
