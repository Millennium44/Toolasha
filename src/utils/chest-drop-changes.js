/**
 * When a chest's drop table changed.
 *
 * The chest ledger (`chest-tally.js`) keeps lifetime counts with no dates, so a drop added or re-rated after most of
 * the openings would be expected of all of them. This says which entries changed, when, and what a chest owed
 * until then: a short built-in list for changes that happened before anything was watching, and a small record of the
 * tables as last seen for every change after that.
 *
 * The record is about the game rather than a character, stays on this device (`toolasha_local_`, one per origin, so
 * test and live are separate) and is not the chest history: `treasureTally` is never written from here.
 */

import { expectedLootPerChest, sameExpected } from './chest-tally.js';

export const DROP_RECORD_KEY = 'toolasha_local_chestDropRecord';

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
