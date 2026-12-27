/**
 * The one record the patch panel keeps: the last copy of the game's tables, and what entries were before each update.
 *
 * One record for the device, in a store the sync never carries, and left out of backups. `tables` is text, so storing
 * it is one string and a login that finds the same build never parses it. The shape, `FORMAT` 1:
 *
 *   {format, cut, server, stamp, fields, tables, patches: [{id, from, fields, was}], chars: {<id>: {base, seen, told}}}
 *
 * - `stamp` is the game data's own `versionTimestamp`. Older data than the kept copy (a tab left open across an
 *   update, a stored copy the game has not refreshed yet) is never compared and never written.
 * - `patches` hold what the changed entries were (`was`, as text too), not a second copy of the tables. `from` is the build they were
 *   compared with: several builds may lie between two logins, so no day is called the day of the update.
 * - A character is shown the patches after `base`; `seen` is the last one it read. When a new one comes, `base` stays
 *   at what was read last, so unread updates add up, and once read the same view stays until the next update.
 * - `told` is the last one its notice has dealt with, which happens at the first login after each update. So it also
 *   says how long ago a character was last played here.
 *
 * Pure: storing it is `patch-changes.js`'s job.
 */

import { CUT, changedEntries, mayReplace, packTables, sharedFields, unpackTables } from './patch-tables.js';

export const FORMAT = 1;

/** Updates kept apart, and how many a character may miss before its place in them is given up */
export const MAX_PATCHES = 5;

/** @returns {number} A build's date in milliseconds; the game sends nanoseconds, which not every browser parses */
export const timeOf = (stamp) => (typeof stamp === 'string' ? Date.parse(stamp.replace(/(\.\d{3})\d+/, '$1')) : NaN);

/** Whether everything but the text of the tables, which is not looked at, has the shape */
const isWhole = (stored) =>
    Boolean(
        stored?.format === FORMAT &&
        Number.isInteger(stored.cut) &&
        typeof stored.tables === 'string' &&
        stored.fields?.items &&
        Array.isArray(stored.patches) &&
        stored.chars &&
        Number.isFinite(timeOf(stored.stamp))
    );

/**
 * @param {*} stored - The record as read
 * @returns {{state: 'none'|'bad'|'ok', record: Object|null}} `record` has its tables and patches parsed
 */
export function openRecord(stored) {
    if (stored === null || stored === undefined) return { state: 'none', record: null };
    try {
        const tables = isWhole(stored) && unpackTables(stored.tables);
        const whole = tables && tables.items && tables.actions && tables.names && Array.isArray(tables.bonusSteps);
        if (!whole) return { state: 'bad', record: null };
        const patches = stored.patches.map((patch) => ({ ...patch, was: unpackTables(patch.was) }));
        return { state: 'ok', record: { ...stored, tables, patches } };
    } catch {
        return { state: 'bad', record: null };
    }
}

/**
 * How the game data in hand stands to the record.
 * @param {string} stamp
 * @param {{stamp: string}} record
 * @returns {'same'|'newer'|'older'|'unknown'}
 */
export function compareStamp(stamp, record) {
    const [mine, kept] = [timeOf(stamp), timeOf(record.stamp)];
    if (!Number.isFinite(mine)) return 'unknown';
    if (mine === kept) return 'same';
    return mine > kept ? 'newer' : 'older';
}

/**
 * Whether the record already holds this build for this character, asked without cutting or parsing any table.
 * @param {*} stored
 * @param {{fields: Object, stamp: string, server: string, characterId: string}} live - As for {@link advance}
 * @returns {boolean}
 */
export function isUpToDate(stored, { fields, stamp, server, characterId }) {
    return (
        isWhole(stored) &&
        stored.cut === CUT &&
        stored.server === server &&
        Boolean(stored.chars[characterId]) &&
        compareStamp(stamp, stored) === 'same' &&
        JSON.stringify(stored.fields) === JSON.stringify(fields)
    );
}

const lastId = (record) => record.patches.at(-1)?.id ?? 0;

/** Two updates as one: the older one's values win, under the newer one's id */
function fold(first, second) {
    const was = { ...second.was };
    for (const [table, entries] of Object.entries(first.was)) {
        was[table] = table === 'bonusSteps' ? entries : { ...second.was[table], ...entries };
    }
    return { ...second, from: first.from, fields: sharedFields(first.fields, second.fields), was };
}

/**
 * The updates still wanted by the characters played here, at most {@link MAX_PATCHES}. Two are folded only where no
 * character's place lies between them, so nobody is shown again what it has read. Where every two are parted by one,
 * the oldest goes: a character that never opens the panel misses it, which is better than telling one twice.
 */
function bounded(patches, chars) {
    const places = Object.values(chars).flatMap(({ seen, told }) => [seen, told]);
    const kept = patches.filter(({ id }) => places.some((place) => id > place));
    while (kept.length > MAX_PATCHES) {
        const at = kept.findIndex((patch, i) => {
            const next = kept[i + 1];
            return next && !places.some((place) => place >= patch.id && place < next.id);
        });
        if (at < 0) kept.shift();
        else kept.splice(at, 2, fold(kept[at], kept[at + 1]));
    }
    return kept;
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
    // Another server is another game, and a copy cut another way holds other numbers: neither is a "before" of this
    const sameGame = state === 'ok' && record.server === server;
    if (!sameGame || record.cut !== CUT) {
        const lost = state === 'bad' ? 'damaged' : sameGame && 'recut';
        return {
            format: FORMAT,
            cut: CUT,
            server,
            stamp,
            fields,
            tables: packTables(tables),
            patches: [],
            chars: { [characterId]: { base: 0, seen: 0, told: 0 } },
            // Said to the player until the next update: what the last one changed can no longer be told
            ...(lost ? { lost } : {}),
        };
    }

    const side = compareStamp(stamp, record);
    let next = stored;
    const sameFields = JSON.stringify(record.fields) === JSON.stringify(fields);
    if ((side === 'newer' || (side === 'same' && !sameFields)) && mayReplace(tables, record.tables)) {
        next = { ...stored, stamp, fields, tables: packTables(tables) };
        const diff = side === 'newer' ? changedEntries(record, { tables, fields }) : null;
        if (diff) {
            const id = lastId(record) + 1;
            // One not played for that many updates starts over when it comes back, as a new one does
            next.chars = Object.fromEntries(
                Object.entries(record.chars).filter(
                    ([who, { told }]) => who === characterId || id - told <= MAX_PATCHES
                )
            );
            next.patches = bounded([...record.patches, { id, from: record.stamp, ...diff }], next.chars).map(
                (patch) => ({ ...patch, was: packTables(patch.was) })
            );
            delete next.lost;
        }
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
 * @returns {{patches: Array<Object>, news: Array<Object>, last: number, unread: boolean}} `news` are the ones its
 *   notice has not dealt with, a part of `patches`
 */
export function viewOf(record, characterId) {
    const last = lastId(record);
    const own = record.chars[characterId] || { base: last, seen: last, told: last };
    const unread = last > own.seen;
    const base = unread ? own.seen : own.base;
    const after = (place) => record.patches.filter(({ id }) => id > place);
    return { patches: after(base), news: after(Math.max(base, own.told)), last, unread };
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
