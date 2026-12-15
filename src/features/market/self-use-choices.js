/**
 * The saved Retransmute / Ignore choices that sit beside the self-use keep list.
 *
 * The keep list (`self-use-wanted.js`) is one mark per item and means only Keep or Sell. The Keep list tab
 * also offers Retransmute and Ignore, which that record cannot hold, so they live in a record of their own and
 * never touch the marks. This file is the pure part: the record's shape, reading it safely, and the sync fold.
 *
 * Stored per character in the settings store as `selfUseChoices_<characterId>`:
 *   `{ v: 1, items: { [itemHrid]: { mode: 'retransmute' | 'ignore' | null, basis: 'marked' | 'unmarked', at: <ms> } } }`
 * `mode: null` is a cleared choice (Keep or Sell was pressed after it): it stays as a stamped entry so the sync
 * fold lets the newer clear beat an older Retransmute on another device, instead of the union bringing it back.
 *
 * `basis` is whether the item carried a mark when the choice was made. Effective choice = the entry's mode while the
 * mark still matches its basis, else the keep-list mark's Keep or Sell.
 *
 * An older build does not know the key: its sync does not own the prefix, so it neither uploads, restores nor
 * reads it, and the marks it does read are exactly what they were. A newer build reading an old profile finds no
 * record, which reads as no choices, so every item keeps the choice its mark gives. A record stamped with a newer
 * `v` than this build knows is read as empty and never overwritten.
 */

/** Storage key base; the key is `${STORAGE_KEY_PREFIX}_${characterId}` */
export const CHOICES_KEY_PREFIX = 'selfUseChoices';

/** The stamp this build writes and reads */
export const CHOICES_VERSION = 1;

/** The choices the record holds (Keep and Sell are the marks') */
export const RECORD_MODES = ['retransmute', 'ignore'];

/** What the item's keep-list mark was when the choice was made: the choice applies only while that still holds */
export const BASES = ['marked', 'unmarked'];

/**
 * Whether a saved entry still applies: it has a mode and the item's mark is as it was when the choice was made.
 * Any later mark change (the tooltip chip, the settings list, Clear all, another device, an older build) retires
 * the entry silently, so a newer Keep or Sell mark always beats an older Retransmute or Ignore.
 * @param {{mode: string|null, basis?: string}|undefined} entry
 * @param {boolean} marked - Whether the item carries a mark now
 * @returns {boolean}
 */
export function entryApplies(entry, marked) {
    return Boolean(entry?.mode) && entry.basis === (marked ? 'marked' : 'unmarked');
}

/**
 * Whether a stored value is a record this build can read and write.
 * @param {*} raw
 * @returns {boolean}
 */
export function isReadableChoices(raw) {
    return (
        Boolean(raw) &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        raw.v === CHOICES_VERSION &&
        Boolean(raw.items) &&
        typeof raw.items === 'object' &&
        !Array.isArray(raw.items)
    );
}

/**
 * A record's entries made safe to read: item hrids with a known mode (or a clear) and a finite stamp.
 * @param {*} raw - A stored value
 * @returns {Object<string, {mode: string|null, at: number}>} Empty for anything unreadable
 */
export function readChoices(raw) {
    if (!isReadableChoices(raw)) return {};
    const out = {};
    for (const [hrid, entry] of Object.entries(raw.items)) {
        if (!hrid.startsWith('/items/') || !entry || typeof entry !== 'object') continue;
        if (entry.mode !== null && !RECORD_MODES.includes(entry.mode)) continue;
        if (!Number.isFinite(entry.at)) continue;
        if (entry.mode !== null && !BASES.includes(entry.basis)) continue;
        out[hrid] =
            entry.mode === null ? { mode: null, at: entry.at } : { mode: entry.mode, basis: entry.basis, at: entry.at };
    }
    return out;
}

/**
 * Entries as the record that is stored.
 * @param {Object<string, {mode: string|null, at: number}>} items
 * @returns {{v: number, items: Object}}
 */
export function toChoicesRecord(items) {
    return { v: CHOICES_VERSION, items };
}

/**
 * The sync fold for one character's choices: per item the newer stamp wins (a clear is a stamp too), a tie
 * settles on the incoming one. A record this build cannot read never replaces one it can.
 * @param {*} local - This device's stored value
 * @param {*} incoming - The downloaded (or uploading) value
 * @returns {*} A record, or one of the two as given when neither is readable
 */
export function mergeChoiceRecords(local, incoming) {
    if (!isReadableChoices(incoming)) return isReadableChoices(local) ? local : incoming;
    if (!isReadableChoices(local)) return incoming;
    const items = readChoices(local);
    for (const [hrid, entry] of Object.entries(readChoices(incoming))) {
        if (!items[hrid] || entry.at >= items[hrid].at) items[hrid] = entry;
    }
    return toChoicesRecord(items);
}
