/**
 * The last finished talisman line ranking, kept for the reroll advisor.
 *
 * A ranking (the Combat Sim's Upgrade tab, the Skilling Optimizer's Talismans section) lives in memory on the section
 * that ran it, in another bundle than the reroll advisor. When one finishes, a small record of it is written here, one
 * per character and talisman type, so the advisor's "Suggest" can aim for the lines that ranking found best for that
 * build.
 *
 * - Local to this device: `talismanLineRanking_` is in `LOCAL_ONLY_KEY_PREFIXES` (sync-payload.js) and owned in
 *   sync-ownership.js. A ranking is a measurement of this device's own gear and prices at one moment.
 * - Only the character's own ranking is kept. A Combat Sim ranking run for another party member (`isSelf === false`) is
 *   never written, so a suggestion can never aim at someone else's build.
 * - Newest wins: two tabs finishing rankings write through one `storage.update` that keeps the record with the later
 *   `at`, so a slower, older run cannot cover a newer one.
 * - The shape is versioned (`v`). A build that finds a version it does not know reads no ranking (never a guess),
 *   and a build that predates this key never reads or syncs it.
 *
 * @typedef {Object} RankingRecord
 * @property {number} v - Record version ({@link RECORD_VERSION})
 * @property {string} characterId
 * @property {string} typeHrid - The talisman type ranked
 * @property {number} at - When the ranking finished (ms since the epoch)
 * @property {string} metricKey
 * @property {string} metricLabel
 * @property {number} grade - The grade a suggestion aims at (the recommended set's, else the simulated one)
 * @property {{kind: 'combat'|'action', zoneHrid?: string, zoneName?: string, tier?: number, hours?: number,
 *   actionHrid?: string, actionName?: string, triedBelt?: string}} forWhat - What it was measured for; `triedBelt` names
 *   a belt the build did not wear (a build that predates it ignores the field)
 * @property {Array<Object>} rows - Per line: `hrid`, `value`, `byGrade?`, `valuePct?`, `errPct?`, and the flags
 *   `special`, `noEffect`, `gainUnreal` when set. Exactly what `planAnyKTarget` reads.
 */

import storage from '../core/storage.js';

const STORE_NAME = 'settings';

/** Base of the per-character, per-type key: `talismanLineRanking_<characterId>_<type>` */
export const RECORD_KEY_BASE = 'talismanLineRanking';

export const RECORD_VERSION = 1;

/** A ranking older than this is called old (gear, prices and the build move on) */
export const OLD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @param {string|number} characterId
 * @param {string} typeHrid - `/talisman_types/combat`, `/talisman_types/skilling`
 * @returns {string}
 */
export function recordKey(characterId, typeHrid) {
    const type = String(typeHrid || '')
        .split('/')
        .pop();
    return `${RECORD_KEY_BASE}_${characterId}_${type}`;
}

const finite = (n) => Number.isFinite(n);

/**
 * The record for a finished ranking, or null when it must not be kept.
 * @param {Object} result - A finished ranking (`status`, `rows`, `grade`, `setGrade`, `set`, `metricKey`, `isSelf`)
 * @param {Object} params
 * @param {string|number} params.characterId - Captured by the caller at the moment the ranking finished
 * @param {string} params.typeHrid
 * @param {string} params.metricLabel
 * @param {Object|null} params.forWhat - See {@link RankingRecord}; null saves nothing
 * @param {number} [params.now]
 * @returns {RankingRecord|null}
 */
export function buildRankingRecord(result, { characterId, typeHrid, metricLabel, forWhat, now = Date.now() }) {
    if (!result || result.status !== 'done' || !forWhat) return null;
    if (characterId === undefined || characterId === null || characterId === '' || !typeHrid) return null;
    // Another player's build: a suggestion must never aim at it
    if (result.isSelf === false) return null;
    const rows = [];
    for (const row of result.rows || []) {
        if (!row?.hrid) continue;
        const entry = { hrid: row.hrid, value: finite(row.value) ? row.value : 0 };
        if (Array.isArray(row.byGrade) && row.byGrade.every(finite)) entry.byGrade = [...row.byGrade];
        if (finite(row.valuePct)) entry.valuePct = row.valuePct;
        if (finite(row.errPct)) entry.errPct = row.errPct;
        if (row.special) entry.special = true;
        if (row.noEffect) entry.noEffect = true;
        if (row.gainUnreal) entry.gainUnreal = true;
        rows.push(entry);
    }
    if (rows.length === 0) return null;
    const grade = Math.floor(result.set?.grade ?? result.setGrade ?? result.grade);
    if (!(grade >= 1)) return null;
    return {
        v: RECORD_VERSION,
        characterId: String(characterId),
        typeHrid,
        at: now,
        metricKey: String(result.metricKey || ''),
        metricLabel: String(metricLabel || result.metricKey || ''),
        grade,
        forWhat,
        rows,
    };
}

/**
 * A stored value as a record for this character and type, or null when it is not one (an unknown version, another
 * character's or type's, or damaged).
 * @param {*} raw
 * @param {string|number} characterId
 * @param {string} typeHrid
 * @returns {RankingRecord|null}
 */
export function readRecord(raw, characterId, typeHrid) {
    let record = raw;
    if (typeof record === 'string') {
        try {
            record = JSON.parse(record);
        } catch {
            return null;
        }
    }
    if (!record || typeof record !== 'object' || record.v !== RECORD_VERSION) return null;
    if (String(record.characterId) !== String(characterId) || record.typeHrid !== typeHrid) return null;
    if (!finite(record.at) || !(record.grade >= 1) || !Array.isArray(record.rows) || !record.forWhat) return null;
    return record;
}

/**
 * Keep a ranking as the character's latest for its type, unless a newer one is already stored.
 * @param {RankingRecord|null} record
 * @returns {Promise<boolean>} True when this record is what is stored afterwards
 */
export async function saveRankingRecord(record) {
    if (!record) return false;
    const key = recordKey(record.characterId, record.typeHrid);
    try {
        const outcome = await storage.update(
            key,
            (current) => {
                const stored = readRecord(current, record.characterId, record.typeHrid);
                return stored && stored.at > record.at ? undefined : record;
            },
            STORE_NAME
        );
        return Boolean(outcome?.written);
    } catch (error) {
        console.error('[TalismanRankingRecord] Saving the ranking failed:', error);
        return false;
    }
}

/**
 * @param {string|number} characterId
 * @param {string} typeHrid
 * @returns {Promise<{status: 'none'}|{status: 'ok', record: RankingRecord}|{status: 'unreadable'}>} `unreadable`: the
 *   store could not be read, or holds something this build does not know (so no ranking is guessed at)
 */
export async function loadRankingRecord(characterId, typeHrid) {
    const key = recordKey(characterId, typeHrid);
    try {
        const raw = await storage.getJSON(key, STORE_NAME, null);
        if (raw === null || raw === undefined) return { status: 'none' };
        const record = readRecord(raw, characterId, typeHrid);
        return record ? { status: 'ok', record } : { status: 'unreadable' };
    } catch (error) {
        console.error('[TalismanRankingRecord] Reading the ranking failed:', error);
        return { status: 'unreadable' };
    }
}

/**
 * How long ago, in words.
 * @param {number} ms
 * @returns {string}
 */
export function ageText(ms) {
    const minutes = Math.floor(Math.max(0, ms) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.floor(hours / 24);
    return `${days} days ago`;
}

/**
 * What a record was measured for, in words: "Smelly Planet T3, DPS, G3" or "Foraging, Profit/hr, G3".
 * @param {RankingRecord} record
 * @returns {string}
 */
export function describeRecord(record) {
    const w = record.forWhat || {};
    const where =
        w.kind === 'combat'
            ? `${w.zoneName || w.zoneHrid || 'a combat zone'}${Number.isFinite(w.tier) ? ` T${w.tier}` : ''}`
            : w.actionName || w.actionHrid || 'a skilling action';
    const tried = w.triedBelt ? `, tried with ${w.triedBelt} (not worn)` : '';
    return `${where}, ${record.metricLabel || record.metricKey}, G${record.grade}${tried}`;
}
