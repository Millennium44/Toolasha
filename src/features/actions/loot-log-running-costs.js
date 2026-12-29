/**
 * What a loot log run used up beyond what its own entry names: food and drinks, entry keys and teas.
 *
 * Counts only, no prices: the loot log prices them on the same sides as the rest of a run's costs.
 * Nothing here is stored.
 */

import { lootEntryIdentity } from './loot-log-analytics.js';
import { DUNGEON_CHEST_ENTRY_KEYS } from '../../utils/dungeon-keys.js';

/**
 * How far the fight's `combatStartTime` may sit from the loot log entry's `startTime` (both the server's
 * clock). Measured live: the entry starts about 15 seconds before the fight.
 */
const FIGHT_EARLY_MS = 5_000;
const FIGHT_LATE_MS = 90_000;

/** A record this close to the run's length is taken as it stands */
const FULL_COVERAGE_MIN = 0.9;
const FULL_COVERAGE_MAX = 1.1;
/** Below this share of the run, what was recorded says too little about the rest */
const MIN_COVERAGE = 0.2;

/** The local player's line of a fight record, never a party member's */
function localPlayer(record, characterId) {
    return (record?.players || []).find((player) =>
        player?.characterId !== undefined && player?.characterId !== null
            ? player.characterId === characterId
            : player?.isCurrentPlayer === true
    );
}

/** How long the record's consumable counts were collected over, in seconds */
function observedSeconds(player) {
    return (player?.consumables || []).reduce((most, line) => Math.max(most, Number(line?.elapsedSeconds) || 0), 0);
}

/**
 * Which fight record belongs to which loot log entry: the same action (and tier, when the record has one),
 * with the fight starting just after the entry does and before it ends. Nearest first, and no record or entry
 * is used twice.
 *
 * @param {Array<Object>} entries - Loot log entries, current and historical
 * @param {Array<Object>} records - Fight snapshots: the session history and the live one
 * @param {*} characterId - The local character
 * @returns {Map<string, Object>} `lootEntryIdentity` to record
 */
export function matchFights(entries, records, characterId) {
    // The live snapshot and an archived one can both describe one fight: the fuller one is kept
    const fights = new Map();
    for (const record of records || []) {
        const player = localPlayer(record, characterId);
        const startMs = new Date(record?.combatStartTime ?? NaN).getTime();
        if (!record?.actionHrid || !player || !Number.isFinite(startMs)) continue;
        const key = `${record.actionHrid}|${startMs}`;
        const held = fights.get(key);
        if (held && observedSeconds(held.player) >= observedSeconds(player)) continue;
        fights.set(key, { record, player, startMs });
    }

    const pairs = [];
    const seen = new Set();
    for (const entry of entries || []) {
        const id = lootEntryIdentity(entry);
        if (seen.has(id)) continue;
        seen.add(id);
        const from = new Date(entry?.startTime ?? NaN).getTime();
        const to = new Date(entry?.endTime ?? NaN).getTime();
        if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
        for (const [key, fight] of fights) {
            const { record, startMs } = fight;
            if (record.actionHrid !== entry.actionHrid) continue;
            const tier = record.difficultyTier;
            if (typeof tier === 'number' && tier !== (Number(entry.difficultyTier) || 0)) continue;
            const after = startMs - from;
            if (after < -FIGHT_EARLY_MS || after > FIGHT_LATE_MS || startMs >= to) continue;
            pairs.push({ id, key, fight, distance: Math.abs(after) });
        }
    }
    pairs.sort((a, b) => a.distance - b.distance);

    const matched = new Map();
    const used = new Set();
    for (const { id, key, fight } of pairs) {
        if (matched.has(id) || used.has(key)) continue;
        used.add(key);
        matched.set(id, fight.record);
    }
    return matched;
}

/**
 * The food and drinks one run used, from its fight record.
 *
 * The count is the measured one (`actualConsumed`), never the blended rate. A record watched for clearly less
 * (or more) of the time than the run lasted is carried to the run's length at its measured rate.
 *
 * @param {Object|null} record - From {@link matchFights}
 * @param {Object} entry - The loot log entry
 * @param {*} characterId - The local character
 * @returns {{state: 'none'|'thin'|'counted'|'scaled', percent?: number,
 *   items: Array<{hrid: string, count: number}>}}
 */
export function fightConsumption(record, entry, characterId) {
    const player = localPlayer(record, characterId);
    if (!player) return { state: 'none', items: [] };

    const lines = (player.consumables || []).filter((line) => line?.itemHrid);
    if (!lines.length) return { state: 'counted', items: [] };

    const span = (new Date(entry.endTime).getTime() - new Date(record.combatStartTime).getTime()) / 1000;
    const observed = observedSeconds(player);
    const coverage = span > 0 ? observed / span : 0;
    if (!(coverage >= MIN_COVERAGE)) return { state: 'thin', items: [] };

    const full = coverage >= FULL_COVERAGE_MIN && coverage <= FULL_COVERAGE_MAX;
    const scale = full ? 1 : 1 / coverage;
    const items = lines
        .map((line) => ({ hrid: line.itemHrid, count: (Number(line.actualConsumed) || 0) * scale }))
        .filter((line) => line.count > 0);
    return full ? { state: 'counted', items } : { state: 'scaled', percent: Math.round(coverage * 100), items };
}

/**
 * Entry keys a dungeon run spent: one per regular chest it dropped (measured). Refinement chests cost none.
 *
 * @param {Object} drops - The entry's drops, keyed `hrid` or `hrid::level`
 * @param {string} keyHrid - The dungeon's entry key
 * @returns {number}
 */
export function entryKeysSpent(drops, keyHrid) {
    return Object.entries(drops || {}).reduce(
        (sum, [hrid, count]) =>
            DUNGEON_CHEST_ENTRY_KEYS[hrid.replace(/::\d+$/, '')] === keyHrid ? sum + (Number(count) || 0) : sum,
        0
    );
}
