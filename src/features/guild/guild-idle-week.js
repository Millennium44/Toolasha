/**
 * Guild idle week: a per-week tally of which members had no action running whenever this
 * script saw the guild roster.
 *
 * The server does not push other members' action changes, so a member's activity is known
 * only from the roster snapshot that arrives at login (and any `guild_characters_updated`
 * the server sends for its own reasons). Each such arrival is one "check". This module
 * keeps those checks, one per guild per 10-minute bucket, so a reload storm (several tabs,
 * characters or devices loading together) is one check, never several.
 *
 * Record: `guildIdleWeek_<guildID>` in the guild history store,
 * `{ v: 1, buckets: { "<floor(at / 10 min)>": { s: [seen ids], i: [idle ids] } } }`.
 * Keyed by bucket, so a merge is a union and merging a record with itself changes nothing.
 * Retention (the last 8 weeks) is measured from the newest bucket IN THE RECORD, never from
 * the clock, so a merge of this device's copy with the gist's own earlier upload gives this
 * device's copy back and a sync never sees an echo.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { INIT_PAYLOAD_FRESH_MS } from './guild-trial-tier-timing.js';

const STORE_NAME = 'guildHistory';
export const KEY_PREFIX = 'guildIdleWeek_';
export const BUCKET_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const WEEK_MS = 7 * DAY_MS;
/** Weeks kept, counting the newest bucket's week */
export const RETAIN_WEEKS = 8;
/** The Unix epoch fell on a Thursday: this many ms after a Monday 00:00 UTC */
const EPOCH_AFTER_MONDAY_MS = 3 * DAY_MS;
/** No real bucket lies past this one (2100-01-01); a key beyond it is corrupt, whatever the clock says */
export const MAX_BUCKET = Math.floor(Date.UTC(2100, 0, 1) / BUCKET_MS);
/** A bucket further ahead of the corrected clock than this never sets the retention cutoff */
const HORIZON_MS = 2 * DAY_MS;
/** A device clock further from the server's than this is corrected by the login timestamp */
const SKEW_TOLERANCE_MS = 5 * 60 * 1000;

/** @returns {string} The storage key of a guild's record */
export function idleWeekKey(guildId) {
    return `${KEY_PREFIX}${guildId}`;
}

/**
 * @param {number} at - Epoch ms
 * @returns {number} The 10-minute bucket holding it
 */
export function bucketOf(at) {
    return Math.floor(at / BUCKET_MS);
}

/**
 * @param {number} at - Epoch ms
 * @returns {number} Epoch ms of the Monday 00:00 UTC that starts the week holding `at`
 */
export function weekStartOf(at) {
    return at - ((at + EPOCH_AFTER_MONDAY_MS) % WEEK_MS);
}

const sortedIds = (list) => [...new Set((Array.isArray(list) ? list : []).map(String))].sort();

/** @returns {{s: string[], i: string[]}|null} A well-formed bucket entry, or null */
function normalizeEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const s = sortedIds(entry.s);
    if (s.length === 0) return null;
    const seen = new Set(s);
    return { s, i: sortedIds(entry.i).filter((id) => seen.has(id)) };
}

/** @returns {Object<string, {s: string[], i: string[]}>} A record's buckets, malformed ones dropped */
function normalizeBuckets(record) {
    const out = {};
    const buckets = record && typeof record === 'object' ? record.buckets : null;
    if (!buckets || typeof buckets !== 'object') return out;
    for (const [key, entry] of Object.entries(buckets)) {
        if (!/^\d+$/.test(key) || !Number.isSafeInteger(Number(key)) || Number(key) > MAX_BUCKET) continue;
        const clean = normalizeEntry(entry);
        if (clean) out[key] = clean;
    }
    return out;
}

/**
 * Which of two entries for one bucket stands: the one that saw more members (a roster over a delta), then the
 * one with more idle, then the lexically smaller text. Symmetric, so the fold is order-free.
 */
function betterEntry(a, b) {
    if (a.s.length !== b.s.length) return a.s.length > b.s.length ? a : b;
    if (a.i.length !== b.i.length) return a.i.length > b.i.length ? a : b;
    return JSON.stringify(a) <= JSON.stringify(b) ? a : b;
}

/**
 * Union two records by bucket and keep the last {@link RETAIN_WEEKS} weeks, counted back from the newest bucket
 * held (never from the clock).
 * @param {Object} local - This device's record
 * @param {Object} incoming - The other record
 * @returns {{v: number, buckets: Object}} The folded record
 */
export function mergeIdleWeeks(local, incoming) {
    const a = normalizeBuckets(local);
    const b = normalizeBuckets(incoming);
    const merged = {};
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        merged[key] = a[key] && b[key] ? betterEntry(a[key], b[key]) : a[key] || b[key];
    }
    const keys = Object.keys(merged);
    const buckets = {};
    // The cutoff counts back from the newest bucket that is not implausibly far ahead of this device's corrected
    // clock. A bucket past that horizon (a fast clock elsewhere) is kept but never anchors the cutoff, so one
    // far-future key cannot age out every real week; it is not dropped either, or a slow-clock device would strip
    // another device's newest buckets and the sync would echo them back.
    const horizon = bucketOf(nowMs() + HORIZON_MS);
    const anchors = keys.map(Number).filter((n) => n <= horizon);
    const cutoff =
        anchors.length > 0
            ? bucketOf(weekStartOf(Math.max(...anchors) * BUCKET_MS) - (RETAIN_WEEKS - 1) * WEEK_MS)
            : -Infinity;
    for (const key of keys.sort((x, y) => Number(x) - Number(y))) {
        if (Number(key) >= cutoff) buckets[key] = merged[key];
    }
    return { v: 1, buckets };
}

/**
 * The members this message names for one guild, and which of them have no action running. Only members present in
 * BOTH maps and whose guild is `guildId` count: a roster entry of another guild is never sampled.
 * @param {string|number} guildId - The guild the message belongs to
 * @param {Object} guildCharacterMap - charId → {guildID, ...}
 * @param {Object} sharableMap - charId → {actionType, ...}
 * @returns {{s: string[], i: string[]}|null} The sample, or null when it names nobody
 */
export function sampleFromRoster(guildId, guildCharacterMap, sharableMap) {
    if (guildId == null || !sharableMap || !guildCharacterMap) return null;
    const seen = [];
    const idle = [];
    for (const [charId, shared] of Object.entries(sharableMap)) {
        const guildChar = guildCharacterMap[charId];
        if (!shared || !guildChar || String(guildChar.guildID) !== String(guildId)) continue;
        seen.push(charId);
        if (!shared.actionType) idle.push(charId);
    }
    return normalizeEntry({ s: seen, i: idle });
}

/** What this device's clock is off the server's, learned from a login's `currentTimestamp` */
let skewMs = 0;
/** guildId → {bucket, seen}: the last sample this tab wrote, so a message burst does not re-read storage */
const lastWritten = new Map();
/** Told a guild id each time a check's write commits, so a drawn tally can re-read the record */
const writeListeners = new Set();

/**
 * Subscribe to committed checks. The write is debounced by storage, so a tally drawn when the roster arrived read
 * the record before it.
 * @param {(guildId: string) => void} listener - Called after a check's write committed
 * @returns {() => void} Unsubscribe
 */
export function onIdleWeekWritten(listener) {
    writeListeners.add(listener);
    return () => writeListeners.delete(listener);
}

/** One save chain per key, so read-fold-writes never interleave */
const saveChains = new Map();

/** @returns {number} Epoch ms on the server's clock as far as this device knows it */
export function nowMs() {
    return Date.now() + skewMs;
}

/** Forget everything held in memory (a character switch or the feature turning off) */
export function resetIdleWeekState() {
    skewMs = 0;
    lastWritten.clear();
    saveChains.clear();
}

/** @returns {boolean} Whether idle checks are recorded (the setting and its parent) */
export function idleWeekEnabled() {
    return config.getSetting('guildIdleDisplay', true) && config.getSetting('guildIdleWeek', true);
}

/**
 * Learn this device's clock error from the server's login timestamp, only from a payload sent just now: the
 * game's replay of a stored login payload (a late start) dates from login, and its age is not a clock error.
 * A payload from the future is always a clock error (this device is behind). A device AHEAD by more than the
 * freshness window cannot be told from a stale replay, so it is left uncorrected.
 * @param {string|number|undefined} serverTimestamp - `init_character_data.currentTimestamp`
 */
export function noteServerTime(serverTimestamp) {
    const server = serverTimestamp ? +new Date(serverTimestamp) : NaN;
    if (!Number.isFinite(server)) return;
    const off = server - Date.now();
    if (-off > INIT_PAYLOAD_FRESH_MS) return;
    skewMs = Math.abs(off) > SKEW_TOLERANCE_MS ? off : 0;
}

/**
 * Record one check for a guild from a roster message. Does nothing when the setting is off.
 * @param {Object} options
 * @param {string|number} options.guildId - Taken from the same message as the maps
 * @param {Object} options.guildCharacterMap - The message's guildCharacterMap
 * @param {Object} options.sharableMap - The message's guildSharableCharacterMap
 * @param {number} [options.at] - Epoch ms; defaults to the (skew-corrected) clock
 * @returns {Promise<boolean>} Whether a write was made
 */
export async function recordIdleCheck({ guildId, guildCharacterMap, sharableMap, at }) {
    try {
        if (!idleWeekEnabled()) return false;
        const sample = sampleFromRoster(guildId, guildCharacterMap, sharableMap);
        if (!sample) return false;
        const bucket = bucketOf(Number.isFinite(at) ? at : nowMs());
        const id = String(guildId);
        const last = lastWritten.get(id);
        if (last && last.bucket === bucket && last.seen >= sample.s.length) return false;
        const marker = { bucket, seen: sample.s.length };
        lastWritten.set(id, marker);
        // Only this write's own marker is cleared when it fails: a newer sample may have set its own since
        const forget = () => {
            if (lastWritten.get(id) === marker) lastWritten.delete(id);
        };

        const key = idleWeekKey(id);
        const incoming = { v: 1, buckets: { [bucket]: sample } };
        const run = async () => {
            const probe = await storage.tryGet(key, STORE_NAME);
            if (probe === null) {
                // Not readable: not written blind, and the next message tries again
                forget();
                return false;
            }
            const stored = probe.found ? probe.value : null;
            try {
                const saved = await storage.set(key, mergeIdleWeeks(stored, incoming), STORE_NAME, false, {
                    fold: (current, held) => mergeIdleWeeks(current, held),
                });
                // A write that did not commit (a restore cancelled it) leaves the bucket unrecorded
                if (saved === false) forget();
                return saved;
            } catch (error) {
                forget();
                throw error;
            }
        };
        const chain = (saveChains.get(key) || Promise.resolve()).then(run, run);
        saveChains.set(key, chain);
        const committed = (await chain) !== false;
        if (committed) for (const listener of [...writeListeners]) listener(id);
        return committed;
    } catch (error) {
        console.error('[GuildIdleWeek] Recording a check failed:', error);
        return false;
    }
}

/**
 * Read a guild's record fresh from storage.
 * @param {string|number} guildId - The guild
 * @returns {Promise<Object|null>} The record, `{v:1,buckets:{}}` when none, or null when it cannot be read
 */
export async function readIdleWeek(guildId) {
    try {
        const probe = await storage.tryGet(idleWeekKey(guildId), STORE_NAME);
        if (probe === null) return null;
        return mergeIdleWeeks(probe.found ? probe.value : null, null);
    } catch (error) {
        console.error('[GuildIdleWeek] Reading the record failed:', error);
        return null;
    }
}

/**
 * The tally over the last 7 days (a rolling window ending at `now`, not the calendar week).
 * @param {Object} record - A guild's record
 * @param {number} now - Epoch ms; the window is the 7 days up to and including its bucket
 * @param {string[]} [roster] - Character ids still in the guild; others are left out
 * @returns {{checks: number, members: Array<{id: string, idle: number, seen: number, lastIdleAt: number}>}}
 *   Members idle at least once, most idle first
 */
export function summarizeWeek(record, now, roster) {
    // An empty roster is "not loaded", not "nobody": it filters nothing
    // The 7 x 24 x 6 buckets ending with the one holding `now`; a bucket a few minutes ahead (another device's
    // clock within the skew tolerance) still counts as now
    const end = bucketOf(now + SKEW_TOLERANCE_MS) + 1;
    const start = bucketOf(now) + 1 - WEEK_MS / BUCKET_MS;
    const allowed = roster && roster.length > 0 ? new Set(roster.map(String)) : null;
    const tally = new Map();
    let checks = 0;
    for (const [key, entry] of Object.entries(normalizeBuckets(record))) {
        const bucket = Number(key);
        if (bucket < start || bucket >= end) continue;
        checks += 1;
        const idleSet = new Set(entry.i);
        for (const id of entry.s) {
            if (allowed && !allowed.has(id)) continue;
            const row = tally.get(id) || { id, idle: 0, seen: 0, lastIdleAt: 0 };
            row.seen += 1;
            if (idleSet.has(id)) {
                row.idle += 1;
                row.lastIdleAt = Math.max(row.lastIdleAt, bucket * BUCKET_MS);
            }
            tally.set(id, row);
        }
    }
    const members = [...tally.values()]
        .filter((row) => row.idle > 0)
        .sort((a, b) => b.idle - a.idle || b.lastIdleAt - a.lastIdleAt || a.id.localeCompare(b.id));
    return { checks, members };
}

registerSyncMerge({
    store: STORE_NAME,
    // The trailing underscore keeps this off any sibling key built without one
    prefix: KEY_PREFIX,
    merge: mergeIdleWeeks,
    label: 'Guild idle week',
    // The display re-reads storage on every draw and the recorder folds under what is stored, so a pulled copy is
    // adopted without a reload
    liveSafe: true,
});
