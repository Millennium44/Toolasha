/**
 * Combat session history
 *
 * The runs before this one, so the loot panel can be asked about them.
 *
 * The collector keeps exactly one snapshot — the run in progress — which is
 * everything the overlay needs and nothing the question "what did last night
 * actually earn" needs. FLoot answers that from a session list, and this is the
 * list.
 *
 * ## What counts as a session
 *
 * The same thing the damage tally counts: the roster and the server's
 * `combatStartTime` together. Either half alone is not enough — the same party
 * in a new zone is a new run, and the same zone with somebody gone is a
 * different run measuring different people.
 *
 * ## Archived on the way out, not on the way in
 *
 * A session is written to history when a *different* one starts, because that is
 * the first moment it is known to be over — nothing in the payload says "this
 * run has ended", and a timer would guess. The consequence is that the newest
 * finished run appears the moment the next one begins, and a run still under way
 * is never in the list. It does not need to be: it is the live session.
 *
 * The snapshot stored is the last one seen of that session, which is its final
 * state, since the loot totals only ever grow.
 *
 * That holds for one observer. Two devices can each hold a different stretch of
 * the same run under the same key, and neither snapshot is the whole of it, so
 * two copies of one session are combined field by field rather than one winning
 * whole — see `mergeSessionRecords`.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { createPersistedRecord } from '../../utils/persisted-record.js';
import {
    clearRecord,
    clearStamp,
    clearedAtOf,
    clearedRecord,
    entriesOf,
    entryStamp,
    mergeClearable,
    withClearClamps,
} from '../../utils/cleared-record.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';

/**
 * Where the list lives.
 *
 * Scoped per character, and resolved at every read and write rather than once:
 * a run is one character's run, and the user switches characters without
 * reloading the page. The pre-scoping global list is adopted by the main
 * character the first time it is read.
 */
const STORE_KEY = 'combatSessionHistory';
const STORE_NAME = 'combatStats';

/**
 * How many runs to keep.
 *
 * Each carries a loot map and a consumable list. Measured from the collector's
 * snapshot shape: a solo run is about 6 KB of JSON and a five-player run with sixty
 * loot slots and eight consumables each about 64 KB, so fifty runs is at worst a
 * little over 3 MB uncompressed in the store (about 0.3 MB gzipped in the sync
 * payload, which gzips before it chunks). Twenty was a guess made before the
 * gold-sources row and the loot panel's Combined view both read this list; older
 * runs fell off the back while the panel still offered "Combined".
 *
 * An older build folds a longer list down to its newest twenty the next time it
 * reads or writes it, which is what it always kept.
 */
export const MAX_SESSIONS = 50;

/**
 * The identity a stored session is merged on: the key `withSession` stamps,
 * or the same thing derived for a snapshot written before it was stamped.
 * @param {Object} session - A stored session
 * @returns {string|null}
 */
function sessionIdentity(session) {
    return session?.key || sessionKey(session);
}

/** When a session began, as a number, for ordering newest first */
function startedAt(session) {
    const raw = session?.combatStartTime;
    const ms = typeof raw === 'number' ? raw : new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : 0;
}

/** When a session was last observed — the instant the stored snapshot was taken */
function lastSeenAt(session) {
    const ms = Number(session?.timestamp);
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * When this device archived a run — stamped by {@link archiveSession}, absent
 * from runs another device or an older build archived.
 */
function archivedAtOf(session) {
    const ms = Number(session?.archivedAt);
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * The instant Clear's epoch is compared against: the later of the run's last
 * snapshot and the moment it was archived. A run that was live when Clear was
 * pressed has a last snapshot from before it; it is archived, and so kept,
 * after. Pre-clear history from elsewhere has neither instant past the epoch.
 */
function recordedAt(session) {
    return Math.max(lastSeenAt(session), archivedAtOf(session)) || startedAt(session);
}

/** The larger of two counters; a side that is not a number defers to the other */
function larger(a, b) {
    if (typeof a !== 'number') return b;
    if (typeof b !== 'number') return a;
    return Math.max(a, b);
}

/** A map of `hrid → count`, each key the larger of the two counts */
function mergeCounterMap(a, b) {
    const merged = { ...(a && typeof a === 'object' ? a : {}) };
    for (const [key, value] of Object.entries(b && typeof b === 'object' ? b : {})) {
        merged[key] = larger(merged[key], value);
    }
    return merged;
}

/**
 * A `totalLootMap`, keyed by the game's own slot key.
 *
 * The slot keys are the server's and identical in both copies of one run, so
 * the union cannot split an item across two rows; each slot's `count` is a
 * running total and takes the larger.
 */
function mergeLoot(a, b) {
    const merged = { ...(a && typeof a === 'object' ? a : {}) };
    for (const [slot, entry] of Object.entries(b && typeof b === 'object' ? b : {})) {
        const held = merged[slot];
        merged[slot] =
            held && entry && typeof entry === 'object'
                ? { ...held, ...entry, count: larger(held.count, entry.count) }
                : entry;
    }
    return merged;
}

/**
 * One consumable line, as two observers of the same run saw it.
 *
 * `actualConsumed` and `elapsedSeconds` are counters and take the larger. The
 * rates (`consumptionRate`, `consumedPerDay`, `timeToZeroSeconds`) and the
 * inventory readings (`currentCount`, `inventoryAmount`, which fall as the
 * stack is drunk) are the later observer's — a max of a rate is meaningless
 * and a max of a stack size is the older reading. `consumed` is a rate times a
 * span, so it is recomputed from the merged duration rather than carried over.
 */
function mergeConsumable(early, late, durationSeconds) {
    const rate = late.consumptionRate;
    return {
        ...early,
        ...late,
        actualConsumed: larger(early.actualConsumed, late.actualConsumed),
        elapsedSeconds: larger(early.elapsedSeconds, late.elapsedSeconds),
        consumed: typeof rate === 'number' ? rate * durationSeconds : late.consumed,
    };
}

/** The consumable lines of one player, keyed by item, the later copy's order first */
function mergeConsumables(early, late, durationSeconds) {
    const byItem = new Map();
    for (const line of Array.isArray(early) ? early : []) {
        if (line?.itemHrid) byItem.set(line.itemHrid, line);
    }

    const merged = [];
    const taken = new Set();
    for (const line of Array.isArray(late) ? late : []) {
        if (!line?.itemHrid) continue;
        taken.add(line.itemHrid);
        const held = byItem.get(line.itemHrid);
        merged.push(held ? mergeConsumable(held, line, durationSeconds) : line);
    }
    for (const [itemHrid, line] of byItem) {
        if (!taken.has(itemHrid)) merged.push(line);
    }
    return merged;
}

/** One player of a run, as the two observers saw them */
function mergePlayer(early, late, durationSeconds) {
    // A later observer who joined after the last chest has no time for it: an earlier one's clock over
    // the same chests stands. `dungeonLootDuration` refuses a clock whose chest count is not the loot's
    const clock =
        !(late.dungeonClock?.lootSeconds > 0) && early.dungeonClock?.lootSeconds > 0
            ? early.dungeonClock
            : late.dungeonClock;
    return {
        ...early,
        ...late,
        ...(clock ? { dungeonClock: clock } : {}),
        loot: mergeLoot(early.loot, late.loot),
        experience: mergeCounterMap(early.experience, late.experience),
        deathCount: larger(early.deathCount, late.deathCount),
        consumables: mergeConsumables(early.consumables, late.consumables, durationSeconds),
    };
}

/**
 * Two observations of the *same* run, combined field by field.
 *
 * Two devices can each hold a different stretch of one run — one watched its
 * first hour, the other its last five minutes — and both archive it under the
 * same `roster|combatStartTime` key. Letting either copy win whole throws away
 * whatever only the other saw. Every field is resolved on what it means:
 *
 * | Field | How |
 * | --- | --- |
 * | `combatStartTime` | the earlier of the two — a run begins once |
 * | `timestamp` (last seen) | the later of the two |
 * | `archivedAt` | the later of the two |
 * | `difficultyTier` | the one recorded; null (mixed) when the two disagree |
 * | `durationSeconds` | start to last-seen, never shorter than either observation |
 * | `players[].loot[slot].count` | counter — the larger |
 * | `players[].experience[skill]` | counter — the larger |
 * | `players[].deathCount` | counter — the larger |
 * | `players[].consumables[].actualConsumed` | counter — the larger |
 * | `players[].consumables[].elapsedSeconds` | counter — the larger |
 * | `players[].consumables[].consumed` | recomputed: merged rate times merged duration |
 * | `players[].consumables[]` rates and stack counts | the later observer's |
 * | `players[].combatStats` | a reading, not a total — the later observer's |
 * | everything else (`battleId`, `actionHrid`, `key`, names) | the later observer's |
 *
 * A player, or a consumable line, that only one side has passes through whole.
 * Symmetric in its arguments for every counter and timestamp; where both were
 * last seen at the same instant the second argument counts as the later.
 *
 * @param {Object} a - One stored session
 * @param {Object} b - Another copy of the same session
 * @returns {Object} The two combined
 */
export function mergeSessionRecords(a, b) {
    if (!a || typeof a !== 'object') return b;
    if (!b || typeof b !== 'object') return a;

    const [early, late] = lastSeenAt(a) <= lastSeenAt(b) ? [a, b] : [b, a];
    const startMs = Math.min(startedAt(a) || Infinity, startedAt(b) || Infinity);
    const earlierStart = startedAt(a) && startedAt(a) <= (startedAt(b) || Infinity) ? a : b;
    const combatStartTime = Number.isFinite(startMs) ? earlierStart.combatStartTime : late.combatStartTime;

    const timestamp = Math.max(lastSeenAt(a), lastSeenAt(b));
    // The span the run covered, floored by what each device measured: a copy
    // with no `timestamp` contributes no end, and must not shorten a duration
    // the other side already recorded
    const spanSeconds = timestamp && Number.isFinite(startMs) ? (timestamp - startMs) / 1000 : 0;
    const durationSeconds = Math.max(spanSeconds, a.durationSeconds || 0, b.durationSeconds || 0);

    const byName = new Map();
    for (const player of early.players || []) {
        if (player?.name) byName.set(player.name, player);
    }
    const players = [];
    const taken = new Set();
    for (const player of late.players || []) {
        if (!player?.name) {
            players.push(player);
            continue;
        }
        taken.add(player.name);
        const held = byName.get(player.name);
        players.push(held ? mergePlayer(held, player, durationSeconds) : player);
    }
    for (const [name, player] of byName) {
        if (!taken.has(name)) players.push(player);
    }

    const merged = { ...early, ...late, durationSeconds, players };
    if (combatStartTime !== undefined) merged.combatStartTime = combatStartTime;
    if (timestamp) merged.timestamp = timestamp;
    const archivedAt = Math.max(archivedAtOf(a), archivedAtOf(b));
    if (archivedAt) merged.archivedAt = archivedAt;
    // Two tiers for one run is a mixed run, whichever copy is later
    const tiers = [a.difficultyTier, b.difficultyTier].filter((tier) => tier !== undefined);
    if (tiers.length === 2 && tiers[0] !== tiers[1]) merged.difficultyTier = null;
    return merged;
}

/**
 * The list on disk, kept through the shared load/save discipline: a read that
 * could not be made keeps the list in memory rather than writing one session
 * over all of them, and a save folds in runs another tab archived. Keyed by
 * session key, with two copies of one run combined by `mergeSessionRecords`
 * rather than one replacing the other, newest first, capped at MAX_SESSIONS.
 *
 * @param {Array<Object>} base - The list as stored
 * @param {Array<Object>} fresh - The list to fold on top
 * @returns {Array<Object>} A new list
 */
export function mergeSessions(base, fresh) {
    const byId = new Map();
    for (const list of [base, fresh]) {
        for (const entry of Array.isArray(list) ? list : []) {
            const id = entry == null ? null : sessionIdentity(entry);
            if (id === null || id === undefined) continue;
            const held = byId.get(id);
            byId.set(id, held ? mergeSessionRecords(held, entry) : entry);
        }
    }
    return [...byId.values()].sort((a, b) => startedAt(b) - startedAt(a)).slice(0, MAX_SESSIONS);
}

/**
 * The fold as stored and synced: {@link mergeSessions} with Clear's epoch
 * applied. A union cannot say "the user threw these away", so a peer's
 * still-full copy brought every cleared run back on the next pull. The epoch is
 * compared against each run's later of last-seen and archived instants
 * ({@link recordedAt}), so a run archived after the Clear survives it. See utils/cleared-record.js. A list stored before the
 * epoch existed is a bare array and reads as never cleared.
 *
 * Stored as a bare array until a Clear has happened, as every earlier build
 * stored it: a build that predates the epoch folds anything else as an empty
 * list, so its next save or upload would drop every run. Only a record that
 * has been cleared carries `{clearedAt, entries}` (see {@link storedShape}).
 */
const foldClearable = mergeClearable(mergeSessions, recordedAt, {
    label: 'combat session',
});

/**
 * The value written for a list: the bare array older builds read, or, once a
 * Clear has happened, the record that carries its epoch.
 * @param {Array<Object>} entries - The runs
 * @param {number} clearedAt - The clear epoch, 0 for none
 * @returns {Array<Object>|{clearedAt: number, entries: Array<Object>}}
 */
function storedShape(entries, clearedAt) {
    return clearedAt > 0 ? clearedRecord(entries, clearedAt) : entries;
}

/**
 * @param {*} base - This device's copy, in either shape
 * @param {*} fresh - The other copy, in either shape
 * @returns {Array<Object>|{clearedAt: number, entries: Array<Object>}} The fold, in {@link storedShape}
 */
export function mergeSessionHistory(base, fresh) {
    const folded = foldClearable(base, fresh);
    return storedShape(folded.entries, folded.clearedAt);
}

const sessionRecord = withClearClamps(
    createPersistedRecord({
        base: STORE_KEY,
        store: STORE_NAME,
        empty: () => [],
        merge: mergeSessionHistory,
        label: 'CombatSessionHistory',
    })
);

/*
 * Registered so a cross-device sync PULL combines this record instead of
 * overwriting it. Registration runs at import time, which is long before the
 * earliest pull (the staggered startup pull, 20s+ after load), so the registry
 * is complete by the time sync consults it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: STORE_NAME,
    base: STORE_KEY,
    merge: mergeSessionHistory,
    label: 'Combat sessions',
    // Every reader goes through `loadSessions` and the one writer through `archiveSession`/`clearSessions`;
    // all of them probe storage and fold it under memory with `mergeSessionHistory`, so a pulled copy is
    // adopted on the next read and the next save keeps it. No reload, no write latch.
    liveSafe: true,
});

/** Whose sessions the record in memory holds — a change means forget them first */
let recordOwner = null;

/**
 * The record, with the departing character's sessions forgotten when the
 * character has changed: the key is resolved per access, and memory must never
 * be written under another character's key.
 * @returns {Object} The persisted record
 */
function record() {
    const owner = dataManager.getCurrentCharacterId?.() || null;
    if (owner !== recordOwner) {
        sessionRecord.reset();
        recordOwner = owner;
    }
    return sessionRecord;
}

/**
 * Which run a snapshot belongs to.
 *
 * @param {Object} data - A collector snapshot, or a `new_battle` payload
 * @returns {string|null} A key, or null when it cannot say
 */
export function sessionKey(data) {
    const players = data?.players || [];
    if (!players.length || !data?.combatStartTime) return null;

    const roster = players.map((player) => player?.name || player?.character?.name || '?').join(',');
    return `${roster}|${data.combatStartTime}`;
}

/**
 * Fold a snapshot into a list, newest first.
 *
 * Pure, so the decisions worth arguing about are testable: a session already in
 * the list is replaced rather than repeated, because the later snapshot is the
 * more complete one — its loot totals include everything the earlier one had.
 *
 * @param {Array<Object>} history - The list as it stands
 * @param {Object} snapshot - A finished session
 * @returns {Array<Object>} A new list
 */
export function withSession(history, snapshot) {
    const key = sessionKey(snapshot);
    if (!key) return history || [];

    const rest = (history || []).filter((entry) => entry.key !== key);
    return [{ ...snapshot, key }, ...rest].slice(0, MAX_SESSIONS);
}

/** How often a reader that cannot hear writes is told the archive may have changed */
const POLL_FALLBACK_MS = 60_000;
/** Bumped by every write to the archive's records that this tab hears about */
let writesHeard = 0;
let watchingWrites = false;

/** Listen, once, for writes to the archive: this tab's when asked for, other tabs' once committed. */
function watchWrites() {
    if (watchingWrites || typeof storage.onWrite !== 'function') return;
    watchingWrites = true;
    storage.onWrite((write) => {
        const { storeName, keys } = write || {};
        if (storeName !== null && storeName !== undefined && storeName !== STORE_NAME) return;
        if (Array.isArray(keys) && !keys.some((key) => typeof key === 'string' && key.startsWith(STORE_KEY))) return;
        writesHeard += 1;
    });
}

/**
 * A token that changes whenever the archive may differ from what a reader last saw.
 *
 * For a reader that redraws on a timer and would otherwise re-read the whole archive each tick: it
 * compares tokens and calls {@link loadSessions} only when this one moved. The token moves with the
 * character (the archive is per character), with every write to the archive (this tab's, another
 * tab's, a sync pull's), and, where other tabs' writes cannot be heard, once a minute.
 *
 * @returns {string} Compare for equality only
 */
export function sessionsRevision() {
    watchWrites();
    const heard = storage.crossTabWritesVisible?.() === true;
    const owner = dataManager.getCurrentCharacterId?.() ?? '';
    return `${owner}:${writesHeard}:${heard ? 0 : Math.floor(Date.now() / POLL_FALLBACK_MS)}`;
}

/**
 * Every finished run, newest first.
 * @returns {Promise<Array<Object>>}
 */
export async function loadSessions() {
    return (await loadSessionsWithStatus()).sessions;
}

/**
 * Every finished run, newest first, and whether storage could be read for it.
 *
 * `loadSessions` answers with whatever is held when a read fails (the in-memory list, or `[]`), which a
 * reader that caches by revision cannot tell from a real answer.
 * @returns {Promise<{sessions: Array<Object>, ok: boolean}>} `ok` is false when the read could not be made
 */
export async function loadSessionsWithStatus() {
    try {
        const sessions = record();
        const ok = (await sessions.load()) === true;
        return { sessions: entriesOf(sessions.get()).slice(), ok };
    } catch (error) {
        console.error('[CombatSessionHistory] Reading the session list failed:', error);
        return { sessions: [], ok: false };
    }
}

/**
 * Add a finished run to the list.
 *
 * @param {Object} snapshot - The last state of the session that ended
 * @returns {Promise<Array<Object>>} The list as it now stands
 */
export async function archiveSession(snapshot) {
    try {
        // Loaded first so a read that could not be made keeps what is in
        // memory rather than writing this one run over the list; the save
        // folds in what another tab archived meanwhile
        const sessions = record();
        await sessions.load();
        // Stamped here, not taken from the snapshot: a run live at a Clear
        // last snapshotted before it, and is archived after
        // On the server's clock, as a Clear is, so a slow device's archive is not read as older than a Clear
        const archivedAt = entryStamp();
        await sessions.update((history) =>
            storedShape(withSession(entriesOf(history), { ...snapshot, archivedAt }), clearedAtOf(history))
        );
        return entriesOf(sessions.get()).slice();
    } catch (error) {
        console.error('[CombatSessionHistory] Archiving a session failed:', error);
        return [];
    }
}

/** Forget every archived run — the one write meant to lose entries. @returns {Promise<void>} */
export async function clearSessions() {
    try {
        // Stamped with the moment, so the Clear outlives a pull of the old copy
        await clearRecord(record(), clearStamp());
    } catch (error) {
        console.error('[CombatSessionHistory] Clearing the session list failed:', error);
    }
}

/**
 * Several sessions added together, as one.
 *
 * Loot is summed per item and durations are added, which is what makes a
 * combined view answer "what has this zone paid me all week" rather than "what
 * did the best hour of it look like".
 *
 * The players are keyed by name rather than by position: across sessions a
 * position means nothing at all, and the same character appears in several.
 *
 * Each player also carries their own `durationSeconds` — the sum of only the
 * sessions *they* appear in, not the group total. A roster is not the same
 * five names across every combined run: somebody who sat out half of them had
 * loot arrive over half the clock, and dividing their total by the full span
 * (the group's `durationSeconds`, still returned for whatever reads it that
 * way) understates their rate, worse the more sessions pile up around them.
 *
 * @param {Array<Object>} sessions - Snapshots
 * @returns {Object|null} One snapshot shaped like the others, or null for none
 */
export function combineSessions(sessions) {
    const usable = (sessions || []).filter((session) => session?.players?.length);
    if (!usable.length) return null;

    const byName = new Map();
    let durationSeconds = 0;

    for (const session of usable) {
        const sessionDuration = session.durationSeconds || 0;
        durationSeconds += sessionDuration;

        for (const player of session.players) {
            const name = player?.name;
            if (!name) continue;

            if (!byName.has(name)) {
                // `consumables` restarts empty like the other totals: `...player`
                // would carry the first session's food bill alone against loot
                // summed over every session, and profit would read too high
                byName.set(name, {
                    ...player,
                    loot: {},
                    experience: {},
                    consumables: [],
                    deathCount: 0,
                    durationSeconds: 0,
                    // One run's clock says nothing about the summed time
                    dungeonClock: undefined,
                });
            }
            const combined = byName.get(name);
            combined.deathCount += player.deathCount || 0;
            combined.durationSeconds += sessionDuration;

            // What was eaten and drunk adds up like the loot it was spent to earn
            for (const line of Array.isArray(player.consumables) ? player.consumables : []) {
                if (!line?.itemHrid) continue;
                const held = combined.consumables.find((entry) => entry.itemHrid === line.itemHrid);
                if (!held) {
                    combined.consumables.push({ ...line });
                    continue;
                }
                held.consumed = (held.consumed || 0) + (line.consumed || 0);
                held.actualConsumed = (held.actualConsumed || 0) + (line.actualConsumed || 0);
                held.elapsedSeconds = (held.elapsedSeconds || 0) + (line.elapsedSeconds || 0);
            }

            // Keyed by item rather than by the game's slot key: two sessions
            // number their slots independently, so merging on the raw key would
            // put the same item in two rows
            for (const entry of Object.values(player.loot || {})) {
                if (!entry?.itemHrid) continue;
                const held = combined.loot[entry.itemHrid] || { itemHrid: entry.itemHrid, count: 0 };
                held.count += entry.count || 0;
                combined.loot[entry.itemHrid] = held;
            }

            // Same shape as loot: summed per skill, not overwritten, so a run
            // that started with the first session's numbers and simply kept
            // them (`experience` is reset to `{}` above precisely so it
            // wouldn't) does not read as "no experience this week"
            for (const [skillHrid, amount] of Object.entries(player.experience || {})) {
                combined.experience[skillHrid] = (combined.experience[skillHrid] || 0) + (amount || 0);
            }
        }
    }

    // The daily burn is the summed use over the player's own summed time, not
    // the rate of whichever session came first
    for (const combined of byName.values()) {
        for (const line of combined.consumables) {
            if (combined.durationSeconds > 0) {
                line.consumedPerDay = Math.ceil(((line.consumed || 0) / combined.durationSeconds) * 86400);
            }
        }
    }

    return {
        combatStartTime: usable[usable.length - 1].combatStartTime,
        durationSeconds,
        combined: true,
        sessionCount: usable.length,
        players: [...byName.values()],
    };
}

/**
 * A session as a line in a picker.
 *
 * @param {Object} session - A snapshot
 * @param {Function} [formatDuration] - Seconds to something readable
 * @returns {string}
 */
export function describeSession(session, formatDuration = (s) => `${Math.round(s / 60)}m`) {
    const started = session?.combatStartTime ? new Date(session.combatStartTime) : null;
    let when = 'Unknown time';
    if (started && !Number.isNaN(started.getTime())) {
        const time = started.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        const now = new Date();
        const today = started.toDateString() === now.toDateString();
        // A time alone is ambiguous across fifty saved runs, so anything not from today carries its date
        // (and the year, once it is from another one)
        const date = today
            ? ''
            : started.toLocaleDateString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  ...(started.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
              });
        when = date ? `${date} ${time}` : time;
    }

    // Clamped for runs archived before durations were clamped at the source —
    // a clock-skewed short run stored a small negative, which read as "(—)"
    return `${when} (${formatDuration(Math.max(0, session?.durationSeconds || 0))})`;
}
