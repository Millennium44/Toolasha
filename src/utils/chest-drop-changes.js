/**
 * When a chest's drop table changed.
 *
 * The chest ledger (`chest-tally.js`) keeps lifetime counts with no dates, so a drop added or re-rated after most of
 * the openings would be expected of all of them. This says which entries changed, when, and what a chest owed
 * until then: a short built-in list for changes that happened before anything was watching, and a small record of the
 * tables as last seen for every change after that. A second record, per character, keeps how many of each chest's
 * openings came before each change, worked out once.
 *
 * Both stay on this device (`toolasha_local_`, one per origin, so test and live are separate) and neither is the
 * chest history: `treasureTally` is never written from here.
 */

import { expectedLootPerChest, sameExpected, splitHolds } from './chest-tally.js';

export const DROP_RECORD_KEY = 'toolasha_local_chestDropRecord';

/** Per character: how many openings of each changed chest and item came before each change */
export const SPLIT_KEY = 'toolasha_local_chestDropSplits';

/** Drops added to an existing chest before the record existed: chest -> item -> when it reached each server */
export const ADDED_DROPS = {
    '/items/purdoras_box_skilling': {
        '/items/explorers_compass': {
            live: Date.parse('2026-12-24T02:06:56Z'),
            test: Date.parse('2026-12-19T13:36:00Z'),
        },
    },
};

/** A game data version ("2026-12-04T05:50:49.874059347Z") in milliseconds, or NaN */
function versionTime(version) {
    if (typeof version !== 'string') return NaN;
    return Date.parse(version.replace(/(\.\d{3})\d+/, '$1'));
}

/** Whether a stored value is a record this module wrote */
function isDropRecord(record) {
    return Boolean(record?.chests && record.changes);
}

/**
 * Fold the current drop tables into the record. Built to be a `storage.update` mutator.
 *
 * The first record, and a chest not seen before, are stored with nothing noted. An entry whose expected count per
 * chest differs (added, removed, or a changed rate or min/max count) is noted with the data's time and the count
 * until then. A device that first looks long after a change (tracker off, a second device) dates it late.
 *
 * @param {Object|undefined} record - What is stored
 * @param {Object|undefined} dropMap - `openableLootDropMap`
 * @param {string|undefined} version - `initClientData.versionTimestamp`
 * @param {number} now - The clock, used when the data carries no readable version
 * @returns {Object|undefined} The record to write, or undefined to write nothing: no change, an empty table, a
 *   stored value that is not a record, or data older than what the record was made from (another tab is ahead)
 */
export function noteDropTables(record, dropMap, version, now) {
    if (!dropMap || Object.keys(dropMap).length === 0) return undefined;
    const first = record === undefined || record === null;
    if (!first && !isDropRecord(record)) return undefined;

    const held = first ? { at: null, chests: {}, changes: {} } : record;
    const dataTime = versionTime(version);
    if (held.at && dataTime < held.at) return undefined;
    const t = Number.isFinite(dataTime) ? dataTime : now;

    const chests = { ...held.chests };
    const changes = { ...held.changes };
    let moved = false;
    for (const [chestHrid, dropTable] of Object.entries(dropMap)) {
        if (!Array.isArray(dropTable) || dropTable.length === 0) continue;
        const next = expectedLootPerChest(dropTable);
        const seen = chests[chestHrid];
        if (!seen) {
            chests[chestHrid] = next;
            moved = true;
            continue;
        }
        const stored = { ...seen };
        let differs = false;
        for (const itemHrid of new Set([...Object.keys(seen), ...Object.keys(next)])) {
            const before = seen[itemHrid] || 0;
            const after = next[itemHrid] || 0;
            if (sameExpected(before, after)) continue;
            differs = true;
            if (after > 0) stored[itemHrid] = after;
            else delete stored[itemHrid];
            const list = changes[chestHrid]?.[itemHrid] || [];
            changes[chestHrid] = { ...changes[chestHrid], [itemHrid]: [...list, { t, before }] };
        }
        if (differs) {
            chests[chestHrid] = stored;
            moved = true;
        }
    }
    if (!moved) return undefined;
    return { at: Number.isFinite(dataTime) ? dataTime : held.at, chests, changes };
}

/**
 * One chest's changed entries, built-in and noticed. For an item in both, the built-in time of the addition wins.
 *
 * @param {Object|null} record - The stored record, or null before it is read
 * @param {string} chestHrid - The chest
 * @param {boolean} testServer - Which server's dates the built-in list uses
 * @returns {Object<string, Array<{t: number, before: number}>>} Item -> changes, oldest first
 */
export function chestChanges(record, chestHrid, testServer) {
    const out = { ...(isDropRecord(record) ? record.changes[chestHrid] : null) };
    for (const [itemHrid, added] of Object.entries(ADDED_DROPS[chestHrid] || {})) {
        const t = testServer ? added.test : added.live;
        const later = (out[itemHrid] || []).filter((change) => change.t > t);
        // The same addition, noticed: the built-in time stands for it
        if (later[0]?.before === 0) later.shift();
        out[itemHrid] = [{ t, before: 0 }, ...later];
    }
    return out;
}

/** What the day rows hold for one chest and item from a day on, and whether recording had started by that day */
function openedSince(rows, chestHrid, itemHrid, from) {
    let count = 0;
    let gained = 0;
    let covered = false;
    for (const row of rows) {
        if (row.d <= from) covered = true;
        if (row.d < from) continue;
        count += row.openings?.[chestHrid]?.count || 0;
        gained += row.openings?.[chestHrid]?.gained?.[itemHrid] || 0;
    }
    return { count, gained, covered };
}

/**
 * How many of a chest's openings came before one change, or undefined when nothing says.
 *
 * @param {Object} input
 * @param {Object|undefined} input.entry - `{ opened, loot, since }` for the chest
 * @param {boolean} input.added - The item did not exist before this change
 * @param {boolean} input.noticing - Noticed by this device, with no split ever stored for it
 * @returns {number|undefined}
 */
function openedBeforeChange({ entry, chestHrid, itemHrid, change, added, noticing, rows, dayOf, now }) {
    const opened = entry?.opened || 0;
    const from = dayOf(change.t);
    const since = openedSince(rows, chestHrid, itemHrid, from);
    // Every box is accounted for by the days since
    if (opened > 0 && since.count >= opened) return 0;
    // The tables change only with a new page, so what is held at the first look after a change was opened before
    // it. Not for a bucket reset after the change
    if (noticing && !((entry?.since || 0) >= change.t)) {
        return opened - (from === dayOf(now) ? Math.min(since.count, opened) : 0);
    }
    if (!since.covered || !(since.count > 0) || opened < since.count) return undefined;
    // An added item cannot have dropped earlier, so rows holding other than the lifetime count of it are not all of
    // the openings since
    if (added && since.gained !== (entry.loot?.[itemHrid] || 0)) return undefined;
    return opened - since.count;
}

/**
 * Make the splits that can now be made. Built to be a `storage.update` mutator.
 *
 * A split that still holds is never re-derived. One that no longer does (reset, import, restored copy) is replaced
 * only from the day rows, and is otherwise left as it is, which reads as not recorded.
 *
 * @param {Object|undefined} current - `{ [chest]: { [item]: { [t]: { openedBefore, since } } } }` as stored
 * @param {Object} input
 * @param {Object|null} input.record - The drop table record
 * @param {Object} input.tally - The chest ledger, read only
 * @param {Array<Object>} input.rows - Day rows `{ d, openings }`
 * @param {(t: number) => string} input.dayOf - Local day id of a time
 * @param {number} input.now - The clock
 * @param {boolean} input.testServer - Which server's dates the built-in list uses
 * @returns {Object|undefined} The record to write, or undefined to write nothing
 */
export function makeSplits(current, { record, tally, rows, dayOf, now, testServer }) {
    if (current !== undefined && (!current || typeof current !== 'object')) return undefined;
    const next = { ...current };
    let moved = false;
    const chests = new Set([...Object.keys(ADDED_DROPS), ...Object.keys(record?.changes || {})]);
    for (const chestHrid of chests) {
        const entry = tally?.[chestHrid];
        for (const [itemHrid, changes] of Object.entries(chestChanges(record, chestHrid, testServer))) {
            const builtIn = ADDED_DROPS[chestHrid]?.[itemHrid]?.[testServer ? 'test' : 'live'];
            for (const [i, change] of changes.entries()) {
                const stored = next[chestHrid]?.[itemHrid]?.[change.t];
                if (splitHolds(stored, entry)) continue;
                const noticing = !stored && change.t !== builtIn;
                // An empty ledger is not proof of a chest never opened: a sync may still bring its count
                if (!noticing && !entry?.opened) continue;
                const openedBefore = openedBeforeChange({
                    entry,
                    chestHrid,
                    itemHrid,
                    change,
                    added: i === 0 && change.before === 0,
                    noticing,
                    rows,
                    dayOf,
                    now,
                });
                if (openedBefore === undefined) continue;
                const split = { openedBefore, since: entry?.since || 0 };
                next[chestHrid] = {
                    ...next[chestHrid],
                    [itemHrid]: { ...next[chestHrid]?.[itemHrid], [change.t]: split },
                };
                moved = true;
            }
        }
    }
    return moved ? next : undefined;
}

/**
 * Keep imported openings, which carry no date, out of "opened since": they are counted as before every change.
 *
 * @param {Object|undefined} current - The stored splits
 * @param {Object} imported - The tally being added
 * @returns {Object|undefined} The record to write, or undefined to write nothing
 */
export function addUndatedToSplits(current, imported) {
    if (!current || typeof current !== 'object') return undefined;
    const next = { ...current };
    let moved = false;
    for (const [chestHrid, entry] of Object.entries(imported || {})) {
        const added = entry?.opened || 0;
        if (!added || !next[chestHrid]) continue;
        next[chestHrid] = Object.fromEntries(
            Object.entries(next[chestHrid]).map(([itemHrid, byTime]) => [
                itemHrid,
                Object.fromEntries(
                    Object.entries(byTime).map(([t, split]) => [
                        t,
                        { ...split, openedBefore: split.openedBefore + added },
                    ])
                ),
            ])
        );
        moved = true;
    }
    return moved ? next : undefined;
}
