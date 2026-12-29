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
 * them: an older choice may then be forgotten (it reads as Auto), but a removed one can never come back.
 *
 * A build without this record does not own the key, so it neither uploads nor reads it and every item is Auto
 * there. A record stamped with a newer `v` than this build knows, or one that is not a record at all, reads as
 * unreadable: every item is Auto, the player is told, and nothing is written over it.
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
    if (deletions.length > MAX_DELETIONS) floor = Math.max(floor, deletions[MAX_DELETIONS].at);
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

/** The record as last read, for the character it was read for; `unreadable` is a read that could not be used */
let cache = { characterId: null, items: {}, unreadable: false };
/** Bumped by every adoption, so a read that started earlier never replaces a newer one */
let generation = 0;
let unsubscribers = [];
const listeners = new Set();

const characterId = () => dataManager.getCurrentCharacterId?.() || null;
const keyFor = (id) => `${CHOICES_KEY_PREFIX}_${id}`;

function adopt(id, items, unreadable = false) {
    cache = { characterId: id, items, unreadable };
    generation += 1;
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
 * @returns {Promise<Object|null>} Its entries (empty when nothing is stored), or null when it cannot be read
 */
async function readStored(id) {
    try {
        const probed = await storage.tryGet(keyFor(id), 'settings');
        if (!probed) return null;
        if (!probed.found) return {};
        return isReadableRecord(probed.value) ? readRecord(probed.value).items : null;
    } catch (error) {
        console.error('[BulkSellChoices] Reading the saved choices failed:', error);
        return null;
    }
}

/** Keep the cache up with another tab's writes and with a sync pull */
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
    const before = generation;
    const items = await readStored(id);
    // A switch during the read, or something newer adopted meanwhile: this answer is not the one to hold
    if (id !== characterId()) return false;
    if (generation !== before && cache.characterId === id) return !cache.unreadable;
    adopt(id, items || {}, items === null);
    return items !== null;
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
const unreadable = () => loaded() && cache.unreadable;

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

/** @returns {Promise<Array|null>} The stored choices read now, or null when they cannot be read */
async function readList() {
    const id = characterId();
    if (!id) return null;
    const items = await readStored(id);
    return items === null || id !== characterId() ? null : toList(items);
}

/**
 * One read-fold-write on the stored record.
 * @param {(record: {items: Object, clearedAt: number}) => Object} change - Gives the record to store
 * @returns {Promise<{ok: boolean, why?: string}>}
 */
async function update(change) {
    watch();
    const id = characterId();
    if (!id) return { ok: false, why: 'no character is loaded' };
    let why = '';
    try {
        const outcome = await storage.update(
            keyFor(id),
            (current) => {
                if (id !== characterId()) why = 'the character changed';
                // Nothing stored is an empty record; one this build cannot read is never written over
                else if (current != null && !isReadableRecord(current)) why = 'the saved choices cannot be read';
                return why ? undefined : change(readRecord(current));
            },
            'settings'
        );
        if (why) return { ok: false, why };
        if (!outcome) return { ok: false, why: 'the choice could not be saved' };
        if (id === characterId()) adopt(id, readRecord(outcome.value).items);
        return { ok: true };
    } catch (error) {
        console.error('[BulkSellChoices] Saving failed:', error);
        return { ok: false, why: 'the choice could not be saved' };
    }
}

/**
 * Set or clear several choices in one write.
 * @param {Array<{itemHrid: string, enhancementLevel: number, choice: 'list'|'now'|null}>} changes
 * @returns {Promise<{ok: boolean, why?: string}>}
 */
function write(changes) {
    return update(({ items, clearedAt }) => {
        for (const { itemHrid, enhancementLevel, choice } of changes) {
            const key = holdKey(itemHrid, enhancementLevel);
            // Later than what is already said about it and than the last Clear all, whatever the clocks do
            items[key] = { choice, at: stampAfter([items[key]?.at, clearedAt]) };
        }
        return toRecord(items, clearedAt);
    });
}

/** @returns {Promise<{ok: boolean, why?: string}>} Every item back to Auto */
function clearAll() {
    return update(({ items, clearedAt }) =>
        toRecord({}, stampAfter([clearedAt, ...Object.values(items).map((entry) => entry.at)]))
    );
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
    cache = { characterId: null, items: {}, unreadable: false };
    generation += 1;
}

export default { load, lookup, unreadable, count, readList, write, clearAll, onChange, stop };
