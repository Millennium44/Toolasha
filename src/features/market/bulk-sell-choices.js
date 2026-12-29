/**
 * Bulk Sell's per-item choice: Auto (the rules), List (post a sell listing) or Now (sell to the buy orders).
 *
 * Stored per character in the settings store as `bulkSellChoices_<characterId>`:
 *   `{ v: 1, items: { [holdKey]: { choice: 'list' | 'now' | null, at: <ms> } }, clearedAt?: <ms> }`
 * keyed like the hold list (`hrid`, or `hrid+level` for an enhanced item), so a level never answers for another.
 *
 * Auto is the absence of a choice. Picking Auto leaves `choice: null`, a dated deletion, so the sync fold lets it
 * beat an older List or Now on another device instead of the union bringing that back. `clearedAt` is Clear all:
 * every entry stamped at or before it reads as Auto, including ones another device made and has not synced.
 * Deletions are never dropped by age. Past {@link MAX_DELETIONS} the oldest go, and `clearedAt` rises to cover
 * them, so a removed choice can never come back. `clearedAt` never rises to a live choice's stamp: where that
 * would take, the deletions newer than the oldest live choice are kept past the bound instead.
 *
 * A build without this record does not own the key, so it neither uploads nor reads it and every item is Auto
 * there. A record stamped with a newer `v` than this build knows, or one that is not a record at all, reads as
 * unreadable: every item is Auto, the player is told, and nothing is written over it. The one exception is a
 * confirmed Clear, which replaces a record that is not one at all (never a newer build's).
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { registerSyncMerge, onSyncPullApplied } from '../../utils/sync-merge-registry.js';
import { stampAfter } from '../../utils/deletion-tombstones.js';
import { holdKey } from './bulk-sell-holds.js';

/** Storage key base; the key is `${CHOICES_KEY_PREFIX}_${characterId}` */
export const CHOICES_KEY_PREFIX = 'bulkSellChoices';

/** The stamp this build writes and reads */
export const CHOICES_VERSION = 1;

/** How many deletions are remembered before the oldest fold into `clearedAt` */
export const MAX_DELETIONS = 1000;

/** The choices a record holds; Auto is `null` */
export const SELL_CHOICES = ['list', 'now'];

/** On a tie in time the choice that sells less eagerly wins, so both sides of a fold agree */
const TIE_RANK = { auto: 2, list: 1, now: 0 };

/** @returns {*} A stored value, parsed when it was stored as text */
function decode(raw) {
    if (typeof raw !== 'string') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return raw;
    }
}

/** Whether a stored value is a record this build can read and write */
function isReadableRecord(raw) {
    const value = decode(raw);
    return (
        Boolean(value) &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        value.v === CHOICES_VERSION &&
        Boolean(value.items) &&
        typeof value.items === 'object' &&
        !Array.isArray(value.items)
    );
}

/** Whether a stored value was written by a newer build than this one */
function isNewerRecord(raw) {
    const value = decode(raw);
    return Boolean(value) && typeof value === 'object' && Number(value.v) > CHOICES_VERSION;
}

/**
 * A readable record's parts, with anything malformed left out.
 * @param {*} raw - A stored value
 * @returns {{items: Object<string, {choice: string|null, at: number}>, clearedAt: number}}
 */
function readRecord(raw) {
    if (!isReadableRecord(raw)) return { items: {}, clearedAt: 0 };
    const value = decode(raw);
    const clearedAt = Number.isFinite(value.clearedAt) && value.clearedAt > 0 ? value.clearedAt : 0;
    const items = {};
    for (const [key, entry] of Object.entries(value.items)) {
        if (!key.startsWith('/items/') || !entry || typeof entry !== 'object') continue;
        if (entry.choice !== null && !SELL_CHOICES.includes(entry.choice)) continue;
        if (!Number.isFinite(entry.at) || entry.at <= clearedAt) continue;
        items[key] = { choice: entry.choice, at: entry.at };
    }
    return { items, clearedAt };
}

/**
 * Entries as the record that is stored: deletions held to their bound, keys in a fixed order.
 * @param {Object<string, {choice: string|null, at: number}>} items
 * @param {number} clearedAt
 * @returns {{v: number, items: Object, clearedAt?: number}}
 */
function toRecord(items, clearedAt) {
    let floor = clearedAt;
    const deletions = Object.values(items)
        .filter((entry) => entry.choice === null)
        .sort((a, b) => b.at - a.at);
    if (deletions.length > MAX_DELETIONS) {
        const oldestLive = Object.values(items).reduce(
            (oldest, entry) => (entry.choice === null ? oldest : Math.min(oldest, entry.at)),
            Infinity
        );
        floor = Math.max(floor, Math.min(deletions[MAX_DELETIONS].at, oldestLive - 1));
    }
    const kept = {};
    for (const key of Object.keys(items).sort()) {
        if (items[key].at > floor) kept[key] = items[key];
    }
    const record = { v: CHOICES_VERSION, items: kept };
    if (floor > 0) record.clearedAt = floor;
    return record;
}

/**
 * The sync fold: per item and level the later word wins (Auto is a word too), and the later Clear all clears
 * what either side made before it. A newer build's record is kept as it is.
 * @param {*} local - This device's stored value
 * @param {*} incoming - The downloaded (or uploading) value
 * @returns {*} A record, or one of the two as given when one is not readable
 */
export function mergeSellChoiceRecords(local, incoming) {
    if (isNewerRecord(local)) return local;
    if (isNewerRecord(incoming)) return incoming;
    if (!isReadableRecord(incoming)) return isReadableRecord(local) ? local : incoming;
    if (!isReadableRecord(local)) return incoming;
    const mine = readRecord(local);
    const theirs = readRecord(incoming);
    const clearedAt = Math.max(mine.clearedAt, theirs.clearedAt);
    const items = { ...mine.items };
    for (const [key, entry] of Object.entries(theirs.items)) {
        const held = items[key];
        const wins =
            !held ||
            entry.at > held.at ||
            (entry.at === held.at && TIE_RANK[entry.choice ?? 'auto'] > TIE_RANK[held.choice ?? 'auto']);
        if (wins) items[key] = entry;
    }
    return toRecord(items, clearedAt);
}

registerSyncMerge({
    store: 'settings',
    base: CHOICES_KEY_PREFIX,
    merge: mergeSellChoiceRecords,
    label: 'Bulk Sell choices',
    // Every writer is a `storage.update` read-fold-write on the stored value; the cache re-reads after a pull
    liveSafe: true,
});

/**
 * The record as last read, for the character it was read for. `problem` says why it cannot be used: the read
 * failed ('unread'), what is stored is not a record ('malformed'), or a newer build wrote it ('newer').
 */
let cache = { characterId: null, items: {}, problem: null };
/**
 * Reads and writes are numbered. Only one started later than what is held may replace it, so a slow read can never
 * put back what a later one, or a write, has already replaced.
 */
let started = 0;
let adopted = 0;
/** Items whose write was answered "not saved" but may still land: Auto writes its deletion for them too */
const doubtful = new Set();
let unsubscribers = [];
const listeners = new Set();

const characterId = () => dataManager.getCurrentCharacterId?.() || null;
const keyFor = (id) => `${CHOICES_KEY_PREFIX}_${id}`;

function adopt(seq, id, items, problem = null) {
    adopted = seq;
    cache = { characterId: id, items, problem };
    for (const listener of listeners) {
        try {
            listener();
        } catch (error) {
            console.error('[BulkSellChoices] A listener failed:', error);
        }
    }
}

/**
 * The stored record now.
 * @param {string} id - Character
 * @returns {Promise<{items: Object, problem: string|null}>} No entries when nothing is stored or it cannot be used
 */
async function readStored(id) {
    try {
        const probed = await storage.tryGet(keyFor(id), 'settings');
        if (!probed) return { items: {}, problem: 'unread' };
        if (!probed.found) return { items: {}, problem: null };
        if (isReadableRecord(probed.value)) return { items: readRecord(probed.value).items, problem: null };
        return { items: {}, problem: isNewerRecord(probed.value) ? 'newer' : 'malformed' };
    } catch (error) {
        console.error('[BulkSellChoices] Reading the saved choices failed:', error);
        return { items: {}, problem: 'unread' };
    }
}

/** Keep the cache up with another tab's writes, with a sync pull, and with a page back from the browser's cache */
function watch() {
    if (unsubscribers.length) return;
    const touched = (keys) =>
        cache.characterId !== null &&
        (!Array.isArray(keys) || !keys.length || keys.includes(keyFor(cache.characterId)));
    unsubscribers.push(
        onSyncPullApplied((written) => {
            if (Array.isArray(written?.settings) && touched(written.settings)) return load();
        })
    );
    if (typeof storage.onWrite !== 'function') return;
    unsubscribers.push(
        storage.onWrite(({ storeName, keys, origin } = {}) => {
            // Back from the page cache: anything may have been written meanwhile, and nothing names it
            if (origin === 'resumed') {
                if (cache.characterId !== null) load();
                return;
            }
            if (origin !== 'remote' || (storeName !== null && storeName !== 'settings')) return;
            if (touched(storeName === null ? null : keys)) load();
        })
    );
}

/**
 * Read the current character's choices into the cache.
 * @returns {Promise<boolean>} Whether they could be read
 */
async function load() {
    watch();
    const id = characterId();
    if (!id) return false;
    const seq = ++started;
    const read = await readStored(id);
    // A switch during the read, or something started later already held: this answer is not the one to hold
    if (id !== characterId()) return false;
    if (seq < adopted && cache.characterId === id) return !cache.problem;
    adopt(seq, id, read.items, read.problem);
    return !read.problem;
}

/** Whether the cache is the current character's */
const loaded = () => cache.characterId !== null && cache.characterId === characterId();

/**
 * @param {string} itemHrid
 * @param {number} [enhancementLevel]
 * @returns {'list'|'now'|null} The remembered choice for exactly this item and level; null is Auto
 */
function lookup(itemHrid, enhancementLevel = 0) {
    if (!loaded()) return null;
    return cache.items[holdKey(itemHrid, enhancementLevel)]?.choice ?? null;
}

/** @returns {boolean} Whether this character's saved choices are there but cannot be used */
const unreadable = () => loaded() && Boolean(cache.problem);

/** @returns {boolean} Whether what is stored is not a record at all, which a confirmed Clear may replace */
const malformed = () => loaded() && cache.problem === 'malformed';

/**
 * Entries of a record as a list.
 * @param {Object<string, {choice: string|null}>} items
 * @returns {Array<{itemHrid: string, enhancementLevel: number, choice: string}>} Those that are not Auto
 */
function toList(items) {
    const out = [];
    for (const [key, entry] of Object.entries(items)) {
        if (entry.choice === null) continue;
        const [itemHrid, level] = key.split('+');
        out.push({ itemHrid, enhancementLevel: Number(level) || 0, choice: entry.choice });
    }
    return out;
}

/** @returns {number} How many items (at a level each) have their own choice */
const count = () => (loaded() ? toList(cache.items).length : 0);

/**
 * @returns {Promise<{characterId: *, choices: Array}|null>} The stored choices read now and whose they are, or null
 *   when they cannot be read
 */
async function readList() {
    const id = characterId();
    if (!id) return null;
    const read = await readStored(id);
    if (read.problem || id !== characterId()) return null;
    return { characterId: id, choices: toList(read.items) };
}

/**
 * One read-fold-write on a character's stored record.
 * @param {string} id - Whose record; refused unless it is still the loaded character
 * @param {(current: *) => ({value: Object}|{why: string})} change - Gives the record to store
 * @param {Function} [onLanded] - Told when a write that was answered "not saved" lands after all
 * @returns {Promise<{ok: boolean, why?: string, value?: *}>}
 */
async function update(id, change, onLanded) {
    watch();
    if (!id) return { ok: false, why: 'no character is loaded' };
    let why = '';
    let during = 0;
    let answeredUnsaved = false;
    const landedLate = () => {
        if (!answeredUnsaved) return;
        answeredUnsaved = false;
        onLanded?.();
        load();
    };
    try {
        const outcome = await storage.update(
            keyFor(id),
            (current) => {
                during = started;
                if (id !== characterId() || dataManager.isCharacterSwitching) {
                    why = 'the character changed';
                    return undefined;
                }
                const next = change(current);
                why = next.why || '';
                return next.value;
            },
            'settings',
            { onLanded: landedLate }
        );
        if (why) return { ok: false, why };
        if (!outcome) {
            answeredUnsaved = true;
            return { ok: false, why: 'the choice could not be saved' };
        }
        if (id === characterId()) {
            // A read started while this was being written may hold either side of it: read once more after it
            const overlapped = started > during;
            adopt(++started, id, readRecord(outcome.value).items);
            if (overlapped) await load();
        }
        return { ok: true, value: outcome.value };
    } catch (error) {
        console.error('[BulkSellChoices] Saving failed:', error);
        return { ok: false, why: 'the choice could not be saved' };
    }
}

/**
 * Set or clear several choices in one write. Auto is written as a dated deletion only where there is something to
 * delete.
 * @param {Array<{itemHrid: string, enhancementLevel: number, choice: 'list'|'now'|null}>} changes
 * @param {{characterId?: *, onLanded?: Function}} [options]
 * @returns {Promise<{ok: boolean, why?: string, set: number, cleared: number}>} Counted from what was stored
 */
async function write(changes, { characterId: id = characterId(), onLanded } = {}) {
    let removed = [];
    const keys = changes.map(({ itemHrid, enhancementLevel }) => holdKey(itemHrid, enhancementLevel));
    const settle = () => keys.forEach((key) => doubtful.delete(key));
    const outcome = await update(
        id,
        (current) => {
            // Nothing stored is an empty record; one this build cannot read is never written over
            if (current != null && !isReadableRecord(current)) return { why: 'the saved choices cannot be read' };
            const { items, clearedAt } = readRecord(current);
            removed = [];
            changes.forEach(({ choice }, i) => {
                const key = keys[i];
                if (choice === null) {
                    if (!items[key] && !doubtful.has(key)) return;
                    if (items[key]?.choice) removed.push(key);
                }
                // Later than what is already said about it and than the last Clear all, whatever the clocks do
                items[key] = { choice, at: stampAfter([items[key]?.at, clearedAt]) };
            });
            return { value: toRecord(items, clearedAt) };
        },
        () => {
            settle();
            onLanded?.();
        }
    );
    if (!outcome.ok) {
        if (outcome.why === 'the choice could not be saved') keys.forEach((key) => doubtful.add(key));
        return { ok: false, why: outcome.why, set: 0, cleared: 0 };
    }
    settle();
    const { items } = readRecord(outcome.value);
    const set = changes.filter(({ choice }, i) => choice !== null && items[keys[i]]?.choice === choice).length;
    return { ok: true, set, cleared: removed.length };
}

/**
 * Every item back to Auto. A stored value that is not a record at all is replaced; a newer build's never is.
 * @param {{onLanded?: Function}} [options]
 * @returns {Promise<{ok: boolean, why?: string}>}
 */
async function clearAll({ onLanded } = {}) {
    const { ok, why } = await update(
        characterId(),
        (current) => {
            if (isNewerRecord(current)) return { why: 'the saved choices are from a newer version' };
            const { items, clearedAt } = readRecord(current);
            return { value: toRecord({}, stampAfter([clearedAt, ...Object.values(items).map((e) => e.at)])) };
        },
        onLanded
    );
    return { ok, why };
}

/**
 * @param {Function} listener - Called whenever the cached choices change
 * @returns {Function} Removes the listener
 */
function onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Forget what is cached and stop watching; `load` starts again */
function stop() {
    for (const unsubscribe of unsubscribers) unsubscribe?.();
    unsubscribers = [];
    cache = { characterId: null, items: {}, problem: null };
    adopted = ++started;
    doubtful.clear();
}

export default { load, lookup, unreadable, malformed, count, readList, write, clearAll, onChange, stop };
