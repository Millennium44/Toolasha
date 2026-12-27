/**
 * The one record the patch panel keeps: the last copy of the game's tables, and what entries were before each update.
 *
 * One record for the device, in a store the sync never carries. `tables` is JSON text, so storing it is one string and
 * a reader that only needs the patches does not walk it. The shape, `FORMAT` 1:
 *
 *   {format, server, stamp, fields, tables, patches: [{id, stamp, fields, was}], chars: {<id>: {base, seen, told}}}
 *
 * - `stamp` is the game data's own `versionTimestamp`. Older data than the kept copy (a tab left open across an
 *   update, a stored copy the game has not refreshed yet) is never compared and never written.
 * - `patches` hold what the changed entries were, not a second copy of the tables.
 * - A character is shown the patches after `base`; `seen` is the last one it read. When a new one comes, `base` stays
 *   at what was read last, so unread updates add up, and once read the same view stays until the next update.
 *
 * Pure: storing it is `patch-changes.js`'s job.
 */

import { changedEntries, mayReplace } from './patch-tables.js';

export const FORMAT = 1;

/** Updates kept apart; older ones are folded together, oldest values winning */
export const MAX_PATCHES = 5;

/** @returns {number} A build's date in milliseconds; the game sends nanoseconds, which not every browser parses */
export const timeOf = (stamp) => (typeof stamp === 'string' ? Date.parse(stamp.replace(/(\.\d{3})\d+/, '$1')) : NaN);

/**
 * @param {*} stored - The record as read
 * @returns {{state: 'none'|'bad'|'ok', record: Object|null}} `record` has its tables parsed
 */
export function openRecord(stored) {
    if (stored === null || stored === undefined) return { state: 'none', record: null };
    try {
        const tables = JSON.parse(stored.tables);
        const whole =
            stored.format === FORMAT &&
            tables?.items &&
            tables.actions &&
            tables.names &&
            Array.isArray(tables.bonusSteps) &&
            stored.fields?.items &&
            Array.isArray(stored.patches) &&
            stored.chars &&
            Number.isFinite(timeOf(stored.stamp));
        return whole ? { state: 'ok', record: { ...stored, tables } } : { state: 'bad', record: null };
    } catch {
        return { state: 'bad', record: null };
    }
}

/**
 * How the game data in hand stands to the record.
 * @returns {'same'|'newer'|'older'|'unknown'}
 */
export function compareStamp(stamp, record) {
    const [mine, kept] = [timeOf(stamp), timeOf(record.stamp)];
    if (!Number.isFinite(mine)) return 'unknown';
    if (mine === kept) return 'same';
    return mine > kept ? 'newer' : 'older';
}

const lastId = (record) => record.patches.at(-1)?.id ?? 0;

/** Two updates as one: the older one's values win, under the newer one's id */
function fold(first, second) {
    const was = { ...second.was };
    for (const [table, entries] of Object.entries(first.was)) {
        was[table] = table === 'bonusSteps' ? entries : { ...second.was[table], ...entries };
    }
    const fields = Object.fromEntries(
        Object.entries(first.fields)
            .map(([table, list]) => [table, list.filter((field) => second.fields[table]?.includes(field))])
            .filter(([, list]) => list.length)
    );
    return { ...second, fields, was };
}

/**
 * The record after a login with this game data.
 * @param {*} stored - The record as stored now
 * @param {Object} live
 * @param {Object|null} live.tables - From `cutTables`; null for half-loaded data
 * @param {Object} live.fields - From `keptFields`
 * @param {string} live.stamp
 * @param {'live'|'test'} live.server
 * @param {string} live.characterId
 * @returns {Object|undefined} What to store; undefined to leave the record as it is
 */
export function advance(stored, { tables, fields, stamp, server, characterId }) {
    if (!tables || !Number.isFinite(timeOf(stamp))) return undefined;
    const { state, record } = openRecord(stored);
    // Another server is another game: its copy is no "before" of this one
    if (state !== 'ok' || record.server !== server) {
        return {
            format: FORMAT,
            server,
            stamp,
            fields,
            tables: JSON.stringify(tables),
            patches: [],
            chars: { [characterId]: { base: 0, seen: 0, told: 0 } },
            // Said to the player until the next update: what the last one changed can no longer be told
            ...(state === 'bad' ? { lost: true } : {}),
        };
    }

    const side = compareStamp(stamp, record);
    let next = stored;
    const sameFields = JSON.stringify(record.fields) === JSON.stringify(fields);
    if ((side === 'newer' || (side === 'same' && !sameFields)) && mayReplace(tables, record.tables)) {
        const diff = side === 'newer' ? changedEntries(record, { tables, fields }) : null;
        // What every character here has read is of no more use
        const read = Math.min(...Object.values(record.chars).map(({ seen }) => seen));
        const patches = diff
            ? [...record.patches.filter(({ id }) => id > read), { id: lastId(record) + 1, stamp, ...diff }]
            : record.patches;
        while (patches.length > MAX_PATCHES) patches.splice(0, 2, fold(patches[0], patches[1]));
        next = { ...stored, stamp, fields, tables: JSON.stringify(tables), patches };
        if (diff) delete next.lost;
    }
    if (!next.chars[characterId]) {
        // A character first seen after an update is told about that one, not about every one kept
        const last = lastId(next);
        const base = Math.max(0, last - 1);
        next = { ...next, chars: { ...next.chars, [characterId]: { base, seen: base, told: base } } };
    }
    return next === stored ? undefined : next;
}

/**
 * The updates a character is shown, and whether they are unread and untold.
 * @param {Object} record
 * @param {string} characterId
 * @returns {{patches: Array<Object>, last: number, unread: boolean, untold: boolean}}
 */
export function viewOf(record, characterId) {
    const last = lastId(record);
    const own = record.chars[characterId] || { base: last, seen: last, told: last };
    const unread = last > own.seen;
    const base = unread ? own.seen : own.base;
    return { patches: record.patches.filter(({ id }) => id > base), last, unread, untold: last > own.told };
}

/**
 * The record once a character has read, or been told about, the updates up to `id`.
 * @param {*} stored
 * @param {string} characterId
 * @param {number} id
 * @param {{read: boolean}} how - `read: false` for the notice alone
 * @returns {Object|undefined} Undefined when nothing changes
 */
export function mark(stored, characterId, id, { read }) {
    const own = stored?.chars?.[characterId];
    if (!own) return undefined;
    const next = { ...own, told: Math.max(own.told, id) };
    if (read && id > own.seen) Object.assign(next, { base: own.seen, seen: id });
    if (next.told === own.told && next.seen === own.seen) return undefined;
    return { ...stored, chars: { ...stored.chars, [characterId]: next } };
}
