/**
 * The self-use keep list: which alchemy outputs this character wants to keep.
 *
 * The self-use alchemy lines in the item tooltip (`utils/self-use-alchemy.js`)
 * used to value every output as kept — at the untaxed buy side, what you would
 * pay for it. Transmuting an ability book then priced every book it can roll at
 * the ask, as if the player wanted all of them, when they want one and sell the
 * rest. So each output is now kept only when it is on this list (valued at the
 * buy side, untaxed) and otherwise sold (bid after the character-aware tax).
 *
 * Marked from the item's own tooltip: a "Keep for self-use" chip, clickable on
 * the tooltips that stay open, and the K key while a chip is on screen — a hover
 * tooltip vanishes the moment the pointer leaves the item, so the key is what
 * makes it usable there. The same pattern as the enhancement source chip (P).
 *
 * What a mark means is the `selfUse_markMeaning` setting's: `sell` (default) marks items to
 * sell and keeps the rest; `keep` marks items to keep and sells the rest. Every reader goes
 * through {@link isKeptForSelfUse}; the stored marks do not change with the mode.
 *
 * Stored per character in the settings store as `selfUseWanted_<characterId>`, a stamped
 * record `{ v: 3, items: [item hrids], stamps?: {hrid: ms}, clearedAt?: ms }`, which the gist sync carries
 * (`features/sync/sync-ownership.js`). The stamp is what makes the default flip to `sell`
 * safe: marks written before it (a bare array, or JSON text of one) were made under the old
 * "keep these" meaning and would invert silently, so an unstamped record reads as no marks,
 * and the sync merge ({@link mergeMarkRecords}) never lets one replace a stamped record. An
 * older build reads the object as no list at all (it accepts only an array), so it neither
 * crashes nor sees the new marks under its old meaning.
 *
 * `items` is always the live marks, so a build that knows only `{ v: 2, items }` (it accepts any
 * `v >= 2`) reads a v3 record's marks unchanged. `stamps` holds when each item's mark last flipped,
 * for marked items and for unmarked ones (a tombstone, so an older copy cannot bring a removed mark
 * back), and `clearedAt` is the last Unmark all. The sync fold goes per item by those stamps. An
 * older build's write keeps `items` and drops the rest (a v2 record again), and the fold takes a v2
 * record whole, as it did before the stamps.
 * The settings panel's review list (ui
 * bundle) reaches this same instance through `Toolasha.Market.selfUseWanted`
 * (rollup externals), so its edits land in the cache the tooltip reads.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { registerSyncMerge, onSyncPullApplied } from '../../utils/sync-merge-registry.js';
import {
    CHOICES_KEY_PREFIX,
    RECORD_MODES,
    entryApplies,
    isReadableChoices,
    mergeChoiceRecords,
    readChoices,
    readClearedAt,
    toChoicesRecord,
} from './self-use-choices.js';

/** Storage key base; the key is `${STORAGE_KEY_PREFIX}_${characterId}` */
export const STORAGE_KEY_PREFIX = 'selfUseWanted';

/** The setting that says what a K mark means: `sell` (default) or `keep` */
export const MARK_MEANING_SETTING = 'selfUse_markMeaning';

/** The chip on an item tooltip */
export const KEEP_CHIP_CLASS = 'toolasha-selfuse-keep-chip';

/** The tooltip section holding the chip */
export const KEEP_SECTION_CLASS = 'mwi-selfuse-keep';

/** The key that toggles the chip on screen */
export const KEEP_KEY = 'k';

/** Alchemy's item-wide bonus drops, which no item's own output table lists */
const BONUS_DROP_HRIDS = [
    '/items/alchemy_essence',
    '/items/small_artisans_crate',
    '/items/medium_artisans_crate',
    '/items/large_artisans_crate',
];

/** @type {Array<string>|null} The current character's list */
let cache = null;

/** Which character `cache` belongs to — a mismatch means it must be reloaded */
let cacheCharId = null;

/** Called with no arguments whenever the list changes */
const listeners = new Set();

/** Every item some decompose or transmute can yield, built once per item map */
let outputIndex = null;
let outputIndexSource = null;

/**
 * The current character id, `'default'` before login.
 * @returns {string}
 */
function currentCharId() {
    return dataManager.getCurrentCharacterId?.() || 'default';
}

/**
 * The storage key for one character.
 * @param {string} charId
 * @returns {string}
 */
function keyFor(charId) {
    return `${STORAGE_KEY_PREFIX}_${charId}`;
}

/**
 * A stored list made safe to read: unique item hrids only.
 * @param {*} value
 * @returns {Array<string>}
 */
function sanitize(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((hrid) => typeof hrid === 'string' && hrid.startsWith('/items/')))];
}

/** The stamp a record written under the `sell` meaning carries (any record at or above it has marks) */
export const RECORD_VERSION = 2;

/** The version this build writes: v2's `items` plus per-item `stamps` and a `clearedAt` floor */
export const MARKS_VERSION = 3;

/**
 * A stored value as a JSON-decoded object: JSON text from an older write is parsed.
 * @param {*} raw
 * @returns {*}
 */
function decode(raw) {
    if (typeof raw !== 'string') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * Whether a stored value is a stamped record. Anything else (a bare array, JSON text,
 * nothing) is pre-update data made under the old "keep these" meaning.
 * @param {*} raw
 * @returns {boolean}
 */
export function isStampedRecord(raw) {
    const value = decode(raw);
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && value.v >= RECORD_VERSION;
}

/**
 * Whether a stored value is a marks record written by a newer build than this one.
 * @param {*} raw
 * @returns {boolean}
 */
export function isNewerMarks(raw) {
    const value = decode(raw);
    return isStampedRecord(value) && Number.isFinite(value.v) && value.v > MARKS_VERSION;
}

/**
 * Live marks, per-item stamps and the Unmark all floor as the record that is stored. Stamps are kept
 * only for item hrids with a positive finite time, in key order, and empty fields are left out, so the
 * same state always stores as the same record.
 * @param {Array<string>} list - The live marks, in the order they are shown
 * @param {Object<string, number>} [stamps]
 * @param {number} [clearedAt]
 * @returns {{v: number, items: Array<string>, stamps?: Object<string, number>, clearedAt?: number}}
 */
function toRecord(list, stamps = {}, clearedAt = 0) {
    const record = { v: MARKS_VERSION, items: sanitize(list) };
    const kept = {};
    for (const hrid of Object.keys(stamps).sort()) {
        const at = stamps[hrid];
        if (hrid.startsWith('/items/') && Number.isFinite(at) && at > 0) kept[hrid] = at;
    }
    if (Object.keys(kept).length > 0) record.stamps = kept;
    if (Number.isFinite(clearedAt) && clearedAt > 0) record.clearedAt = clearedAt;
    return record;
}

/**
 * A stored value's marks with their stamps. An unstamped record (a bare array, JSON text) has none; a v2
 * record's marks carry no stamps (0), and so does any mark an older build wrote into a v3 record.
 * @param {*} raw
 * @returns {{live: Array<string>, stamps: Object<string, number>, clearedAt: number}}
 */
function readMarks(raw) {
    const value = decode(raw);
    if (!isStampedRecord(value)) return { live: [], stamps: {}, clearedAt: 0 };
    const stamps = {};
    if (value.stamps && typeof value.stamps === 'object' && !Array.isArray(value.stamps)) {
        for (const [hrid, at] of Object.entries(value.stamps)) {
            if (hrid.startsWith('/items/') && Number.isFinite(at) && at > 0) stamps[hrid] = at;
        }
    }
    const clearedAt = Number.isFinite(value.clearedAt) && value.clearedAt > 0 ? value.clearedAt : 0;
    // A mark at or under the Unmark all floor reads unmarked; an unstamped one counts at 0, so any floor clears it
    const live = sanitize(value.items).filter((hrid) => !(clearedAt > 0 && (stamps[hrid] ?? 0) <= clearedAt));
    return { live, stamps, clearedAt };
}

/**
 * The sync fold for the marks of one character. Between two v3 records it goes per item: the side whose
 * stamp for the item is later decides whether it is marked (an unmark is a stamp too, so it holds against
 * an older mark), and a tie settles on the incoming side. An item a side has no stamp for counts at 0
 * there, marked or not as that side's `items` says, so a stamped change beats an unstamped one and two
 * unstamped sides settle on the incoming one. The later Unmark all floor unmarks every mark at or before
 * it, an unstamped one too (it counts at 0). The folded `items` are sorted, so both argument orders give
 * the same record and two devices never re-upload each other's ordering.
 *
 * When either side is a v2 record the incoming one is taken whole, as before per-item stamps: v2 is what an
 * older build writes, and its write drops every stamp, so a per-item fold would let this device's older
 * stamped mark overrule that build's later unmark. An unstamped value (a bare array or its JSON text: marks
 * made under the old "keep these" meaning) never replaces a stamped record, in either order. A record from
 * a newer build is never folded: a stored one is kept, and an incoming one leaves the stored one as it is
 * (as the choices fold does), since this build cannot fold what it does not know.
 * @param {*} local - This device's stored value
 * @param {*} incoming - The downloaded (or uploading) value
 * @returns {*} The folded record, or one of the two as given
 */
export function mergeMarkRecords(local, incoming) {
    if (!isStampedRecord(incoming)) return isStampedRecord(local) ? local : incoming;
    if (!isStampedRecord(local)) return incoming;
    if (isNewerMarks(local) || isNewerMarks(incoming)) return local;
    if (decode(local).v !== MARKS_VERSION || decode(incoming).v !== MARKS_VERSION) return incoming;
    const mine = readMarks(local);
    const theirs = readMarks(incoming);
    const floor = Math.max(mine.clearedAt, theirs.clearedAt);
    const stamps = {};
    const live = [];
    const seen = new Set();
    for (const hrid of [...mine.live, ...theirs.live, ...Object.keys(mine.stamps), ...Object.keys(theirs.stamps)]) {
        if (seen.has(hrid)) continue;
        seen.add(hrid);
        const localAt = mine.stamps[hrid] ?? 0;
        const incomingAt = theirs.stamps[hrid] ?? 0;
        const marked = incomingAt >= localAt ? theirs.live.includes(hrid) : mine.live.includes(hrid);
        const at = Math.max(localAt, incomingAt);
        if (at > 0) stamps[hrid] = at;
        // An unstamped mark counts at 0: any floor from either side unmarks it
        if (marked && !(floor > 0 && at <= floor)) live.push(hrid);
    }
    return toRecord(live.sort(), stamps, floor);
}

registerSyncMerge({
    store: 'settings',
    base: STORAGE_KEY_PREFIX,
    merge: mergeMarkRecords,
    label: 'Self-use marks',
    // Every writer (`update`, `retireOldMarks`) is a `storage.update` read-fold-write on the stored value; the cache
    // is display only and re-reads on the next change
    liveSafe: true,
});

registerSyncMerge({
    store: 'settings',
    base: CHOICES_KEY_PREFIX,
    merge: mergeChoiceRecords,
    label: 'Self-use choices',
    // Every writer is a `storage.update` read-fold-write on the stored value; the cache is display only
    liveSafe: true,
});

// ---- The Retransmute / Ignore choices (self-use-choices.js): a record of their own, never the marks ----

/** @type {Object<string, {mode: string|null, at: number}>|null} The current character's entries */
let choicesCache = null;

/** Which character `choicesCache` belongs to */
let choicesCharId = null;

/** Bumped on every adoption, so a read that started before one knows it is stale */
let choicesGeneration = 0;

/**
 * The storage key of one character's choices.
 * @param {string} charId
 * @returns {string}
 */
function choicesKeyFor(charId) {
    return `${CHOICES_KEY_PREFIX}_${charId}`;
}

/**
 * Make entries the choices cache for a character.
 * @param {string} charId
 * @param {Object} entries
 */
function adoptChoices(charId, entries) {
    choicesCache = entries;
    choicesCharId = charId;
    choicesGeneration += 1;
}

/**
 * Read one character's choices record, telling a failed read from an absent record.
 * @param {string} charId
 * @returns {Promise<Object|null>} The entries ({} when nothing is stored), null when the read could not be made
 */
async function readChoicesFromStorage(charId) {
    const key = choicesKeyFor(charId);
    const probed = await storage.tryGet(key, 'settings');
    if (!probed) return null;
    if (!probed.found) return {};
    const raw = typeof storage.parseJSON === 'function' ? storage.parseJSON(probed.value, key, null) : probed.value;
    return readChoices(raw);
}

/**
 * Load the current character's choices, reloading whenever the character changed since the cache was filled. A
 * failed read answers no choices and caches nothing, so the next call reads again.
 * @returns {Promise<Object>} The entries
 */
async function loadChoices() {
    watchOtherTabs();
    const charId = currentCharId();
    if (choicesCache !== null && choicesCharId === charId) return choicesCache;
    const generation = choicesGeneration;
    let entries = null;
    try {
        entries = await readChoicesFromStorage(charId);
    } catch (error) {
        console.error('[SelfUseWanted] Reading the saved choices failed:', error);
    }
    // A failed read is not an empty record: nothing is cached, so the next call reads again
    if (entries === null) return {};
    // A switch during the read must not file these under the newcomer; a change adopted meanwhile is newer
    if (charId !== currentCharId()) return entries;
    if (generation !== choicesGeneration && choicesCache !== null && choicesCharId === charId) return choicesCache;
    if (generation !== choicesGeneration) return entries;
    adoptChoices(charId, entries);
    return entries;
}

/**
 * Re-read the cached character's choices after another tab or a sync pull wrote them, and tell listeners.
 * @returns {Promise<void>}
 */
async function reloadChoices() {
    const charId = choicesCharId;
    if (charId === null) return;
    const generation = choicesGeneration;
    try {
        const entries = await readChoicesFromStorage(charId);
        // A failed re-read leaves what is cached as it is
        if (entries === null) return;
        if (charId !== currentCharId() || charId !== choicesCharId) return;
        if (generation !== choicesGeneration) return reloadChoices();
        adoptChoices(charId, entries);
        notify();
    } catch (error) {
        console.error('[SelfUseWanted] Reload of the saved choices failed:', error);
    }
}

/**
 * Set or clear one item's saved Retransmute / Ignore choice in one read-check-write (`storage.update`), checked
 * against what is stored: the character is captured first and re-checked inside the transaction and after it (a
 * switch writes nothing and files nothing under the newcomer), and a record stamped by a newer build is left alone.
 * @param {string} itemHrid
 * @param {'retransmute'|'ignore'|null} mode - Null clears the item's choice
 * @param {string} [owner] - The character the caller meant: a different current character refuses the write, so a
 *   press that outlived a switch never stamps the newcomer's record
 * @returns {Promise<boolean>} Whether it was saved (a write that landed for the owner counts, even when the
 *   character changed right after)
 */
async function writeChoice(itemHrid, mode, owner) {
    if (mode !== null && !RECORD_MODES.includes(mode)) return false;
    const charId = currentCharId();
    if (owner !== undefined && owner !== null && owner !== charId) return false;
    watchOtherTabs();
    // The cache is loaded: `getChoice` reads the mark from it
    try {
        await load();
    } catch (error) {
        console.error('[SelfUseWanted] Loading the keep list failed:', error);
    }
    if (charId !== currentCharId()) return false;
    const choicesKey = choicesKeyFor(charId);
    let refused = false;
    try {
        // The mark and the choice are read and written in one transaction: the basis is the mark stored at this
        // instant, never a cache another tab or a pull has outrun, and no mark change (which retires choices
        // against it) can land between the read and the write
        const outcome = await serialized(() =>
            storage.updateMany('settings', [keyFor(charId), choicesKey], (values) => {
                const current = values[choicesKey];
                // Nothing stored is an empty record; one this build cannot read is never overwritten
                if (charId !== currentCharId() || (current != null && !isReadableChoices(current))) {
                    refused = true;
                    return undefined;
                }
                const basis = parseStored(values[keyFor(charId)]).includes(itemHrid) ? 'marked' : 'unmarked';
                const items = readChoices(current);
                const floor = readClearedAt(current);
                // A clear is always stamped, even for an item this device holds no entry for: an older Ignore or
                // Retransmute made on another device that has not synced here yet must lose to this later press.
                // Later than anything this record already says about the item, whatever the clocks do, and past
                // the last Clear all, which would otherwise read it as cleared
                const at = Math.max((items[itemHrid]?.at ?? 0) + 1, floor + 1, Date.now());
                items[itemHrid] = mode === null ? { mode, at } : { mode, basis, at };
                return { [choicesKey]: toChoicesRecord(items, floor) };
            })
        );
        if (refused || !outcome) {
            if (refused) {
                console.warn('[SelfUseWanted] Saved choice not written: the character changed or the record is newer');
            } else {
                console.error('[SelfUseWanted] Saved choice could not be written');
            }
            return false;
        }
        // It landed for the character it was meant for; a switch since then only means nothing is adopted here
        if (charId === currentCharId()) {
            adoptChoices(charId, readChoices(outcome.values[choicesKey]));
            notify();
        }
        return true;
    } catch (error) {
        console.error('[SelfUseWanted] Saving a choice failed:', error);
        return false;
    }
}

/**
 * Read one character's stored marks value, telling a failed read from an absent one.
 * @param {string} charId
 * @returns {Promise<{raw: *}|null>} `raw` is null when nothing is stored; null when the read could not be made
 */
async function readRawMarks(charId) {
    const key = keyFor(charId);
    const probed = await storage.tryGet(key, 'settings');
    if (!probed) return null;
    if (!probed.found) return { raw: null };
    const raw = typeof storage.parseJSON === 'function' ? storage.parseJSON(probed.value, key, null) : probed.value;
    return { raw };
}

/**
 * Load the current character's list, reloading whenever the character changed
 * since the cache was filled. A failed read answers an empty list and caches
 * nothing, so the next call reads again.
 * @returns {Promise<Array<string>>}
 */
async function load() {
    watchOtherTabs();
    const charId = currentCharId();
    if (cache === null || cacheCharId !== charId) {
        const generation = cacheGeneration;
        const read = await readRawMarks(charId);
        if (!read) return cache !== null && cacheCharId === charId ? cache : [];
        const stored = parseStored(read.raw);
        // A switch that landed during the read must not file this list under the newcomer
        if (charId !== currentCharId()) return stored;
        // A change adopted while this read was out is newer than what it read
        if (generation !== cacheGeneration && cache !== null && cacheCharId === charId) return cache;
        // A stop during the read (cache cleared, generation bumped) must not be undone by adopting:
        // the list would be cached with nobody listening for other tabs' marks. Return the read
        // without caching it; the next load() re-subscribes and reads afresh.
        if (generation !== cacheGeneration) return stored;
        adopt(charId, stored);
        retireOldMarks(charId);
    }
    return cache;
}

/**
 * Make a list the cache for a character.
 * @param {string} charId
 * @param {Array<string>} list
 */
function adopt(charId, list, { local = true } = {}) {
    cache = list;
    cacheCharId = charId;
    cacheGeneration += 1;
    if (local) localGeneration += 1;
}

/** Bumped on every adoption, so a read that started before one knows it is stale */
let cacheGeneration = 0;

/**
 * Bumped only when this tab adopts a list of its own (a load or a change): a
 * re-read that started before one may predate it. Re-reads adopting each
 * other's results do not count — they are ordered by {@link reloadSeq}.
 */
let localGeneration = 0;

/** Numbers each re-read as it starts; the latest-started one that resolves wins */
let reloadSeq = 0;

/** The sequence number of the re-read whose list the cache holds */
let adoptedReloadSeq = 0;

/** Unsubscribe from `storage.onWrite`, while listening */
let unsubscribeWrites = null;

/** Unsubscribe from the sync's pull announcement, while listening */
let unsubscribePulls = null;

/**
 * Hear other tabs' writes to the cached character's key, and reload it when
 * one lands: a mark made in another tab otherwise never reached this tab's
 * tooltips until a reload. `storeName: null` is a page back from the bfcache,
 * which could not hear anything, so it reloads too.
 */
function watchOtherTabs() {
    // A sync pull writes through this tab's own storage, which `onWrite` reports as local and the watch below
    // ignores; the pull announces itself instead. The cache is display only (every writer folds on the stored
    // value), so a re-read of the stored list is the whole refresh.
    if (!unsubscribePulls) {
        unsubscribePulls = onSyncPullApplied((written) => {
            const keys = written?.settings;
            if (Array.isArray(keys) && choicesCharId !== null && keys.includes(choicesKeyFor(choicesCharId))) {
                reloadChoices();
            }
            if (cache === null || cacheCharId === null) return;
            if (Array.isArray(keys) && keys.includes(keyFor(cacheCharId))) return reloadFromStorage();
        });
    }
    if (unsubscribeWrites || typeof storage.onWrite !== 'function') return;
    unsubscribeWrites = storage.onWrite(({ storeName, keys, origin } = {}) => {
        if (origin !== 'remote' && storeName !== null) return;
        if (storeName !== null && storeName !== 'settings') return;
        if (
            choicesCharId !== null &&
            (storeName === null ||
                !Array.isArray(keys) ||
                keys.length === 0 ||
                keys.includes(choicesKeyFor(choicesCharId)))
        ) {
            reloadChoices();
        }
        if (cache === null || cacheCharId === null) return;
        if (Array.isArray(keys) && keys.length > 0 && !keys.includes(keyFor(cacheCharId))) return;
        reloadFromStorage();
    });
}

/**
 * Stop hearing other tabs' writes (feature teardown), and forget the cache:
 * whatever another tab writes while nobody listens is never announced again,
 * so the next `load()` reads the key afresh rather than trusting a list that
 * can no longer be kept current. A re-read in flight is dropped with it.
 */
function stopWatching() {
    unsubscribeWrites?.();
    unsubscribeWrites = null;
    unsubscribePulls?.();
    unsubscribePulls = null;
    cache = null;
    cacheCharId = null;
    cacheGeneration += 1;
    choicesCache = null;
    choicesCharId = null;
    choicesGeneration += 1;
}

/**
 * Re-read the cached character's list after another tab wrote it, and tell
 * listeners. Dropped when the character changed or a later-started re-read
 * already won; read again when this tab adopted its own list meanwhile.
 * @returns {Promise<void>}
 */
async function reloadFromStorage() {
    const charId = cacheCharId;
    const generation = localGeneration;
    reloadSeq += 1;
    const seq = reloadSeq;
    try {
        const read = await readRawMarks(charId);
        // A failed re-read leaves what is cached as it is
        if (!read) return;
        const { raw } = read;
        const stored = parseStored(raw);
        if (charId !== currentCharId() || charId !== cacheCharId) return;
        // A re-read that started later read a list at least this new, and already won
        if (seq < adoptedReloadSeq) return;
        if (generation !== localGeneration) {
            // This tab adopted its own list while the read was out: what was read may predate
            // it, but may also hold the remote write that sent it. Read once more, after both.
            reloadFromStorage();
            return;
        }
        adoptedReloadSeq = seq;
        adopt(charId, stored, { local: false });
        notify();
        // An older tab, or a sync pull, wrote the pre-update shape after this tab loaded: load() will not
        // retire it again this session. The retire is conditional, so a stamped record is never clobbered.
        if (raw !== undefined && raw !== null && !isStampedRecord(decode(raw))) retireOldMarks(charId);
    } catch (error) {
        console.error('[SelfUseWanted] Reload after another tab wrote failed:', error);
    }
}

/** Tell every listener the list changed, and relabel the chips on screen */
function notify() {
    if (typeof document !== 'undefined' && cache !== null) {
        for (const chip of document.querySelectorAll(`.${KEEP_CHIP_CLASS}`)) {
            const hrid = chip.getAttribute('data-item-hrid');
            if (hrid) chip.textContent = keepChipLabel(cache?.includes(hrid) ?? false);
        }
    }
    for (const listener of listeners) {
        try {
            listener();
        } catch (error) {
            console.error('[SelfUseWanted] Listener failed:', error);
        }
    }
}

/**
 * A stored value as a list. Only a stamped record has marks: an array or JSON text of one
 * is pre-update data made under the old "keep these" meaning, and reads as none.
 * @param {*} raw
 * @returns {Array<string>}
 */
function parseStored(raw) {
    const value = decode(raw);
    return readMarks(value).live;
}

/**
 * Rewrite an unstamped record (marks from before the meaning flipped to `sell`) as an empty
 * stamped one, once, so it stops standing in for marks and the stamped record beats an
 * older device's copy in the sync fold. Leaves a record another tab stamped meanwhile, and
 * a character that has nothing stored, alone. Fire and forget: reads already treat the old
 * record as empty, so nothing waits on this.
 * @param {string} charId
 */
async function retireOldMarks(charId) {
    try {
        await serialized(() =>
            storage.update(
                keyFor(charId),
                (current) => {
                    if (charId !== currentCharId()) return undefined;
                    if (current === undefined || current === null || isStampedRecord(current)) return undefined;
                    return toRecord([]);
                },
                'settings'
            )
        );
    } catch (error) {
        console.error('[SelfUseWanted] Clearing pre-update marks failed:', error);
    }
}

/**
 * Change the current character's list in one read-fold-write transaction
 * (`storage.update`), so the change is applied to what is stored — not to this
 * tab's cache, which another tab's mark or a second quick click may have
 * outrun — and adopt what was stored.
 *
 * The character is captured before and checked inside the transaction and
 * again after it: a switch landing in between writes nothing, and the result
 * is never filed under the newcomer.
 * @param {(list: Array<string>) => Array<string>} change
 * @param {string} [owner] - The character the caller meant: a different current character refuses the write
 * @param {{clearAll?: boolean}} [options] - `clearAll`: an Unmark all, which also moves the record's floor
 * @returns {Promise<Array<string>|null>} The saved list, null when the character changed, the record is from a
 *   newer build, or the write failed
 */
async function update(change, owner, { clearAll = false } = {}) {
    const charId = currentCharId();
    if (owner !== undefined && owner !== null && owner !== charId) return null;
    const key = keyFor(charId);
    const choicesKey = choicesKeyFor(charId);
    watchOtherTabs();
    let switched = false;
    let newer = false;
    // The mark change and the retirement of the choices it overturns commit in one transaction: another tab's
    // Retransmute / Ignore lands wholly before it (made against the old mark, so retired here) or wholly after it
    // (made against the new mark, and stamped later), never in between
    const outcome = await serialized(() =>
        storage.updateMany('settings', [key, choicesKey], (values) => {
            if (charId !== currentCharId()) {
                switched = true;
                return undefined;
            }
            // A record from a newer build is never overwritten (a rolled-back device); its marks still read
            if (isNewerMarks(values[key])) {
                newer = true;
                return undefined;
            }
            const stored = readMarks(values[key]);
            const before = stored.live;
            const next = sanitize(change(before));
            const flipped = [...next.filter((h) => !before.includes(h)), ...before.filter((h) => !next.includes(h))];
            // Each flipped item is stamped (an unmark too, as a tombstone), later than anything the record says
            // about it and past the last Unmark all, whatever the clocks do. Only the flipped items: re-stamping
            // the rest would let this press overrule another device's later change to them. An Unmark all also
            // moves the floor past every stamp here, so a mark another device made before it, not synced yet, is
            // unmarked when it arrives.
            const now = Date.now();
            const stamps = { ...stored.stamps };
            let clearedAt = stored.clearedAt;
            if (clearAll) {
                clearedAt = Math.max(clearedAt + 1, now, ...Object.values(stamps).map((at) => at + 1));
                for (const hrid of flipped) stamps[hrid] = clearedAt;
            } else {
                for (const hrid of flipped) stamps[hrid] = Math.max((stamps[hrid] ?? 0) + 1, clearedAt + 1, now);
            }
            const record = toRecord(next, stamps, clearedAt);
            const out = { [key]: record };
            const current = values[choicesKey];
            // A choices record from a newer build is never overwritten; the marks still save
            if (flipped.length === 0 || (current != null && !isReadableChoices(current))) return out;
            // Each flipped item's choice is stamped cleared, unless it was made against the new mark: the basis
            // alone would bring an older Retransmute / Ignore back once the mark is flipped back (K twice), and a
            // stamp also beats an older choice another device has not synced here yet
            const items = readChoices(current);
            for (const hrid of flipped) {
                const entry = items[hrid];
                if (entryApplies(entry, next.includes(hrid))) continue;
                items[hrid] = { mode: null, at: Math.max((entry?.at ?? 0) + 1, now) };
            }
            out[choicesKey] = toChoicesRecord(items, readClearedAt(current));
            return out;
        })
    );
    if (newer) {
        console.warn('[SelfUseWanted] Keep list not saved: the stored record is from a newer version');
        return null;
    }
    if (switched || charId !== currentCharId()) {
        console.warn('[SelfUseWanted] Keep list not saved: the character changed while it was written');
        return null;
    }
    if (!outcome) {
        console.error('[SelfUseWanted] Keep list could not be saved');
        return null;
    }
    const next = parseStored(outcome.values[key]);
    adopt(charId, next);
    if (outcome.written.includes(choicesKey)) adoptChoices(charId, readChoices(outcome.values[choicesKey]));
    notify();
    return next;
}

/**
 * Run one storage write after every earlier one this module started: `updateMany` refuses a key another write of
 * this tab still carries, so two quick presses would otherwise fail the second
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
function serialized(run) {
    const result = writeTail.then(run, run);
    writeTail = result.then(
        () => undefined,
        () => undefined
    );
    return result;
}

/** The tail of the module's write queue (see `serialized`) */
let writeTail = Promise.resolve();

/**
 * Whether an item can come out of some decompose or transmute — the items a
 * keep mark changes anything for, and so the only ones whose tooltip gets the chip.
 * @param {string} itemHrid
 * @returns {boolean}
 */
function isAlchemyOutput(itemHrid) {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    if (!itemDetailMap) return false;
    if (outputIndex === null || outputIndexSource !== itemDetailMap) {
        outputIndex = new Set(BONUS_DROP_HRIDS);
        for (const details of Object.values(itemDetailMap)) {
            const alchemy = details?.alchemyDetail;
            for (const output of alchemy?.decomposeItems || []) outputIndex.add(output?.itemHrid);
            for (const drop of alchemy?.transmuteDropTable || []) outputIndex.add(drop?.itemHrid);
        }
        outputIndexSource = itemDetailMap;
    }
    return outputIndex.has(itemHrid);
}

const selfUseWanted = {
    load,

    /**
     * The current character's list as a set, loaded if needed.
     * @returns {Promise<Set<string>>}
     */
    async getSet() {
        return new Set(await load());
    },

    /**
     * The cached list, synchronously (empty before the first load or right after a switch).
     * @returns {Array<string>}
     */
    getCached() {
        return cache !== null && cacheCharId === currentCharId() ? [...cache] : [];
    },

    /**
     * Whether an item carries a K mark, from the cache. What the mark means is the
     * `selfUse_markMeaning` setting's: valuations ask {@link isKeptForSelfUse} instead.
     * @param {string} itemHrid
     * @returns {boolean}
     */
    isMarked(itemHrid) {
        return cache !== null && cacheCharId === currentCharId() && cache.includes(itemHrid);
    },

    /**
     * The current character's saved Retransmute / Ignore choices, loaded if needed.
     * @returns {Promise<Object<string, {mode: string|null, at: number}>>}
     */
    loadChoices,

    /**
     * One item's saved Retransmute / Ignore choice from the cache, synchronously.
     * @param {string} itemHrid
     * @returns {'retransmute'|'ignore'|null} Null: no saved choice, the item's mark gives Keep or Sell
     */
    getChoice(itemHrid) {
        if (choicesCache === null || choicesCharId !== currentCharId()) return null;
        const entry = choicesCache[itemHrid];
        return entryApplies(entry, this.isMarked(itemHrid)) ? entry.mode : null;
    },

    /**
     * Retire every saved Retransmute / Ignore choice of the current character (Clear all).
     * @param {string} [owner] - The character the caller meant: a different current character refuses the clear
     * @returns {Promise<boolean>} Whether it was saved
     */
    async clearChoices(owner) {
        const charId = currentCharId();
        if (owner !== undefined && owner !== null && owner !== charId) return false;
        let refused = false;
        try {
            const outcome = await serialized(() =>
                storage.update(
                    choicesKeyFor(charId),
                    (current) => {
                        if (charId !== currentCharId() || (current != null && !isReadableChoices(current))) {
                            refused = true;
                            return undefined;
                        }
                        const items = readChoices(current);
                        // A floor past every entry stored here, so a choice another device made before this Clear all
                        // and has not synced yet is cleared too when it arrives (no per-item stamp could name it)
                        let floor = Math.max(readClearedAt(current) + 1, Date.now());
                        for (const entry of Object.values(items)) floor = Math.max(floor, entry.at + 1);
                        // Each live entry is also stamped cleared at the floor, later than its live copy elsewhere, so a
                        // build that does not know the floor (and drops it on its next write) still folds the clear in
                        for (const hrid of Object.keys(items)) {
                            if (items[hrid].mode !== null) items[hrid] = { mode: null, at: floor };
                        }
                        return toChoicesRecord(items, floor);
                    },
                    'settings'
                )
            );
            if (refused || !outcome) return false;
            if (charId === currentCharId()) {
                adoptChoices(charId, readChoices(outcome.value));
                notify();
            }
            return true;
        } catch (error) {
            console.error('[SelfUseWanted] Clearing the saved choices failed:', error);
            return false;
        }
    },

    /**
     * Save, or clear with null, one item's Retransmute / Ignore choice. Never touches the marks.
     * @param {string} itemHrid
     * @param {'retransmute'|'ignore'|null} mode
     * @returns {Promise<boolean>} Whether it was saved
     */
    setChoice: writeChoice,

    /**
     * Mark or unmark one item.
     * @param {string} itemHrid
     * @param {boolean} keep
     * @param {string} [owner] - The character the caller meant (see `update`)
     * @returns {Promise<boolean|null>} Whether it is now marked, null when nothing was saved
     */
    async setKept(itemHrid, keep, owner) {
        const saved = await update((list) => (keep ? [...list, itemHrid] : list.filter((h) => h !== itemHrid)), owner);
        return saved ? saved.includes(itemHrid) : null;
    },

    /**
     * Flip one item's mark.
     * @param {string} itemHrid
     * @returns {Promise<boolean|null>} Whether it is now marked, null when nothing was saved
     */
    async toggle(itemHrid) {
        const saved = await update((list) =>
            list.includes(itemHrid) ? list.filter((h) => h !== itemHrid) : [...list, itemHrid]
        );
        return saved ? saved.includes(itemHrid) : null;
    },

    /**
     * Unmark everything for the current character.
     * @param {string} [owner] - The character the caller meant (see `update`)
     * @returns {Promise<boolean>} Whether it was saved
     */
    async clear(owner) {
        return (await update(() => [], owner, { clearAll: true })) !== null;
    },

    /**
     * Be told when the list changes.
     * @param {() => void} listener
     * @returns {() => void} Unsubscribe
     */
    onChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },

    isAlchemyOutput,

    /** For the settings bundle, which reaches this module only through the cross-bundle global */
    MARK_MEANING_SETTING,
    getMarkMeaning,

    stopWatching,

    /** Forget the cache (tests) */
    _reset() {
        stopWatching();
        cache = null;
        cacheCharId = null;
        cacheGeneration = 0;
        choicesGeneration = 0;
        localGeneration = 0;
        reloadSeq = 0;
        adoptedReloadSeq = 0;
        outputIndex = null;
        outputIndexSource = null;
        listeners.clear();
    },
};

/**
 * What a K mark means right now: `sell` (a marked output is sold, the rest kept; the
 * default) or `keep` (a marked output is kept, the rest sold).
 * @returns {'sell'|'keep'}
 */
export function getMarkMeaning() {
    try {
        return config.getSettingValue?.(MARK_MEANING_SETTING, 'sell') === 'keep' ? 'keep' : 'sell';
    } catch {
        return 'sell';
    }
}

/**
 * The one answer to "does self-use keep this output?" for every valuation, tooltip
 * line and "instead of buying" lookup. A mark means keep in `keep` mode and sell in
 * `sell` mode, so this is `marked` or `!marked`.
 * @param {string} itemHrid
 * @param {Set<string>|Array<string>} [marked] - A marked list already in hand (a snapshot a
 *   valuation was started with); the cached list when omitted
 * @returns {boolean}
 */
export function isKeptForSelfUse(itemHrid, marked) {
    const isMarked = marked
        ? Array.isArray(marked)
            ? marked.includes(itemHrid)
            : marked.has(itemHrid)
        : selfUseWanted.isMarked(itemHrid);
    return getMarkMeaning() === 'sell' ? !isMarked : isMarked;
}

/**
 * A key for everything a self-use valuation reads from the marks: the mode and the
 * marked list. A cache keyed on it is dropped by either changing.
 * @param {Set<string>|Array<string>} [marked]
 * @returns {string}
 */
export function keptSignature(marked) {
    return `${getMarkMeaning()}|${[...(marked || [])].sort().join(',')}`;
}

/**
 * The chip's text for an item.
 * @param {boolean} marked - Whether the item carries a K mark
 * @returns {string}
 */
export function keepChipLabel(marked) {
    if (getMarkMeaning() === 'sell') return marked ? '☑ Sell (not kept) (K)' : '☐ Sell (K)';
    return marked ? '☑ Kept (K)' : '☐ Keep (K)';
}

/**
 * The hover text of the chip.
 * @returns {string}
 */
export function keepChipTitle() {
    if (getMarkMeaning() === 'sell') {
        return (
            'Sell (not kept): self-use alchemy lines value a marked output as sold after tax; every other ' +
            'output is kept, valued at what you would pay for it. Click, or press K.'
        );
    }
    return (
        'Keep for self-use: self-use alchemy lines value a kept output at what you would pay for it; ' +
        'every other output is valued as sold after tax. Click, or press K.'
    );
}

/**
 * The self-use footnote under the tooltip lines.
 * @returns {string}
 */
export function selfUseFootnote() {
    if (getMarkMeaning() === 'sell') {
        return 'Self-use: marked outputs sold after tax, the rest kept at what you would pay. K on a tooltip marks it sold.';
    }
    return 'Self-use: kept outputs at what you would pay, the rest sold after tax. K on a tooltip marks it kept.';
}

/**
 * The tooltip section for one item: the compact chip, which the K key also flips.
 * @param {string} itemHrid
 * @param {boolean} marked
 * @returns {string} HTML
 */
export function buildKeepChipHTML(itemHrid, marked) {
    return (
        `<span class="${KEEP_CHIP_CLASS}" data-item-hrid="${itemHrid}" style="cursor: pointer;" ` +
        `title="${keepChipTitle()}">${keepChipLabel(marked)}</span>`
    );
}

/** Relabel every chip on screen (the mark meaning changed) */
export function relabelKeepChips() {
    if (typeof document === 'undefined') return;
    for (const chip of document.querySelectorAll(`.${KEEP_CHIP_CLASS}`)) {
        const hrid = chip.getAttribute('data-item-hrid');
        if (!hrid) continue;
        chip.textContent = keepChipLabel(cache !== null && cacheCharId === currentCharId() && cache.includes(hrid));
        chip.setAttribute('title', keepChipTitle());
    }
}

let toggleHandlers = null;

/**
 * Flip the mark of the item a chip names, and relabel every chip for it.
 * @param {HTMLElement} chip
 * @returns {Promise<void>}
 */
async function flipChip(chip) {
    const itemHrid = chip.getAttribute('data-item-hrid');
    if (!itemHrid) return;
    const kept = await selfUseWanted.toggle(itemHrid);
    if (kept === null) return;
    for (const other of document.querySelectorAll(`.${KEEP_CHIP_CLASS}`)) {
        if (other.getAttribute('data-item-hrid') === itemHrid) other.textContent = keepChipLabel(kept);
    }
}

/**
 * Make the chip live: a click on it, or K while one is on screen.
 * @param {() => boolean} [isEnabled] - Asked on every click and keypress; false makes both inert
 */
export function installKeepToggle(isEnabled = () => true) {
    if (typeof document === 'undefined' || toggleHandlers) return;

    const onClick = (event) => {
        const chip = event.target?.closest?.(`.${KEEP_CHIP_CLASS}`);
        if (!chip || !isEnabled()) return;
        event.preventDefault();
        event.stopPropagation();
        flipChip(chip);
    };

    const onKeyDown = (event) => {
        if (event.key?.toLowerCase() !== KEEP_KEY || event.ctrlKey || event.altKey || event.metaKey) return;
        if (event.repeat || !isEnabled()) return;

        // Never steal a keystroke from chat, a price box or any other field being typed into
        const target = event.target;
        const tag = target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;

        // The newest chip is the tooltip the pointer is on
        const chips = document.querySelectorAll(`.${KEEP_CHIP_CLASS}`);
        const chip = chips[chips.length - 1];
        if (!chip) return;

        event.preventDefault();
        flipChip(chip);
    };

    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    toggleHandlers = { onClick, onKeyDown };
}

/**
 * Remove the chip's listeners.
 */
export function uninstallKeepToggle() {
    if (typeof document === 'undefined' || !toggleHandlers) return;
    document.removeEventListener('click', toggleHandlers.onClick, true);
    document.removeEventListener('keydown', toggleHandlers.onKeyDown, true);
    toggleHandlers = null;
}

export default selfUseWanted;
