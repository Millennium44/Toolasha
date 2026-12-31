/**
 * Account data
 *
 * Every character on the account, read back out of what each of them already
 * wrote down.
 *
 * Nothing here talks to the game about a character you are not logged into,
 * because nothing can. What exists is the residue each character leaves in
 * IndexedDB while you play it — an hourly networth series, a queue snapshot
 * taken on the way out, a loot log, a trade history — and every one of those
 * stores is keyed `<something>_<characterId>`. So the account is enumerated by
 * scanning keys, and each character's figures are whatever its own recorders
 * last managed to store.
 *
 * That makes everything below a *last known* rather than a current value, and
 * the panel says so. The alternative — recomputing a networth for a character
 * whose inventory we cannot see — would be a number with nothing behind it.
 *
 * The arithmetic is exported separately from the reading, because the reading
 * needs a database and the arithmetic is what is worth testing.
 */

import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import { SNAPSHOT_PREFIX as BRIEFING_PREFIX, readSnapshotsFromKeys } from '../briefing/briefing-snapshot-store.js';
import { queueTimeLeft } from '../queue-monitor/queue-projection.js';
import { normalizeLegacySnapshot } from '../queue-monitor/queue-snapshot-legacy.js';
import { withoutHouseSpikes } from '../networth/networth-house-spikes.js';
import { showToast } from '../../utils/toast.js';
import { recordReloadPrompt } from '../../core/reload-log.js';
import { idsFromRecordKeys, recordKeysFor } from '../../utils/chunked-history.js';
import { readHiddenCharacters, isHiddenNow } from '../../utils/hidden-characters.js';
import { offlineCapTrusted } from '../queue-monitor/queue-cap-trust.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import {
    MODE_IRONCOW,
    MODE_STANDARD,
    MODE_UNKNOWN,
    modeGroup,
    modeGroupLabel,
    readAccountModes,
} from './account-modes.js';

/** Where each recorder puts its per-character keys */
export const NETWORTH_STORE = 'networthHistory';
export const QUEUE_STORE = 'queueSnapshots';
export const LOOT_STORE = 'lootLogHistory';
export const SETTINGS_STORE = 'settings';

const NETWORTH_PREFIX = 'networth_';
const QUEUE_PREFIX = 'queueSnapshot_';
/** This device's last look at a character's queue (`queue-snapshot.js`), in the same store; no sync carries it */
const QUEUE_SEEN_PREFIX = 'queueSeen_';
const LOOT_PREFIX = 'lootLog_';
const TRADE_PREFIX = 'tradeHistory_';

/**
 * The chunked recorders, whose keys are `<prefix>_<characterId>_<chunkId>`.
 *
 * The networth series and the loot log are stored one record per month and per
 * hour respectively (see `utils/chunked-history.js`), so a character that has
 * been migrated has no `networth_<id>` key at all and would vanish from the
 * account if only the single-key prefixes were scanned. Both shapes are read,
 * because a character not logged into since the migration shipped still has the
 * old one.
 */
const NETWORTH_RECORD_PREFIX = 'networthSeries';
const LOOT_RECORD_PREFIX = 'lootLogRec';

/** Character id → name, accumulated as you play each one */
export const NAMES_KEY = 'accountCharacterNames';

/**
 * Whether a stored name can be shown.
 * @param {*} name - One character's entry
 * @returns {boolean}
 */
function usableName(name) {
    return typeof name === 'string' && name.trim() !== '';
}

/**
 * Fold two copies of the names map, per character id: no id on either side is dropped, a name that cannot be
 * shown never beats one that can, and where both sides hold a name the `incoming` one wins (the sync registry's
 * contract), on a pull as on an upload. A pull that kept this device's name instead would leave it differing from
 * the gist, and the loop guard would owe a push every cycle, two devices trading the name back and forth. The
 * entries carry no stamp, so which of two different names is newer cannot be told: the cost is a renamed
 * character showing its old name until it logs in again, which rewrites its own entry.
 * @param {*} local - This device's copy
 * @param {*} incoming - The other copy
 * @returns {Object<string, string>} The merged map
 */
export function mergeAccountNames(local, incoming) {
    const base = local && typeof local === 'object' && !Array.isArray(local) ? local : {};
    const fresh = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : {};
    const merged = { ...base };
    for (const [id, name] of Object.entries(fresh)) {
        if (!(id in merged) || !usableName(merged[id]) || usableName(name)) merged[id] = name;
    }
    return merged;
}

// Two devices that each logged in a different character each hold a name the other lacks; a whole-key pull kept
// one map and dropped the other's names. Every reader re-reads storage and the writer is one `storage.update`, so
// a pulled copy is adopted without a reload
registerSyncMerge({
    store: SETTINGS_STORE,
    key: NAMES_KEY,
    merge: mergeAccountNames,
    liveSafe: true,
    label: 'Account character names',
});

/** Past this, a queue snapshot describes a session long since over */
export const STALE_SNAPSHOT_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a gathered account stays good enough to redraw from */
const CACHE_TTL_MS = 60 * 1000;

/** Enough points for a trend, few enough to keep the merge cheap */
const MAX_COMBINED_POINTS = 400;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The character ids a set of keys names.
 *
 * @param {Array<string>} keys - Keys from one store
 * @param {string} prefix - The recorder's prefix, e.g. `networth_`
 * @returns {Array<string>} Character ids, in key order, deduplicated
 */
export function idsFromKeys(keys, prefix) {
    const ids = [];
    const seen = new Set();
    for (const key of keys) {
        if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
    }
    return ids;
}

/**
 * One character's networth series, whichever shape it is stored in.
 *
 * The pre-migration single key wins when it is there, because its presence means
 * the split has not happened yet and any records beside it are a half-finished
 * migration rather than the record. Reading is one key per month rather than a
 * whole-store `getAll()`: this store also holds twenty-five item-level detail
 * snapshots per character, and pulling a year of inventories into memory to
 * assemble a list of timestamps and totals is not a trade worth making.
 *
 * @param {Array<string>} keys - Every key in the networth store
 * @param {string} id - Whose series
 * @returns {Promise<Array<{t: number, total: number}>>} The series, oldest first, read as the net worth chart reads it
 */
async function readSeries(keys, id) {
    const legacy = await storage.get(`${NETWORTH_PREFIX}${id}`, NETWORTH_STORE, null);
    if (Array.isArray(legacy) && legacy.length > 0) return withoutHouseSpikes(legacy);

    const points = [];
    for (const key of recordKeysFor(keys, NETWORTH_RECORD_PREFIX, id)) {
        const chunk = await storage.get(key, NETWORTH_STORE, null);
        if (Array.isArray(chunk)) points.push(...chunk);
    }

    points.sort((a, b) => (a?.t || 0) - (b?.t || 0));
    return withoutHouseSpikes(points);
}

/**
 * Add several characters' networth series into one line.
 *
 * The series are independent — each character records only while you are
 * playing it — so the timestamps never line up and summing point for point is
 * not available. Each character instead holds its last recorded total forward
 * until it records another, which is the same assumption the number itself
 * makes: an alt you have not logged into is worth what it was worth when you
 * left it.
 *
 * A character contributes nothing before its first point rather than zero, so
 * the combined line does not step up every time a character's history begins.
 * `contributors` says how many were actually counted at each point, which is
 * what lets the panel avoid presenting a partial total as the account.
 *
 * @param {Object<string, Array<{t: number, total: number}>>} seriesById - Per character, oldest first
 * @param {Object} [options] - Options
 * @param {number} [options.maxPoints] - Downsample beyond this many points
 * @returns {Array<{t: number, total: number, contributors: number}>} Combined, oldest first
 */
export function combineSeries(seriesById, { maxPoints = MAX_COMBINED_POINTS } = {}) {
    const entries = Object.entries(seriesById || {})
        .map(([id, series]) => [id, (series || []).filter((p) => p && Number.isFinite(p.t)).sort((a, b) => a.t - b.t)])
        .filter(([, series]) => series.length > 0);

    if (entries.length === 0) return [];

    const stamps = [...new Set(entries.flatMap(([, series]) => series.map((p) => p.t)))].sort((a, b) => a - b);

    const cursors = new Map(entries.map(([id]) => [id, 0]));
    const held = new Map();
    const combined = [];

    for (const t of stamps) {
        for (const [id, series] of entries) {
            let index = cursors.get(id);
            while (index < series.length && series[index].t <= t) {
                held.set(id, series[index].total || 0);
                index += 1;
            }
            cursors.set(id, index);
        }

        let total = 0;
        for (const value of held.values()) total += value;
        combined.push({ t, total, contributors: held.size });
    }

    return downsample(combined, maxPoints);
}

/**
 * Thin a series to a point budget, keeping the ends.
 *
 * The last point is the one every figure in the panel is drawn from, so it is
 * the one thinning must not drop.
 *
 * @param {Array<Object>} points - Series, oldest first
 * @param {number} maxPoints - Budget
 * @returns {Array<Object>} At most `maxPoints` points
 */
export function downsample(points, maxPoints) {
    if (!Array.isArray(points) || points.length <= maxPoints || maxPoints < 2) return points;

    const step = (points.length - 1) / (maxPoints - 1);
    const thinned = [];
    for (let i = 0; i < maxPoints - 1; i++) thinned.push(points[Math.round(i * step)]);
    thinned.push(points[points.length - 1]);
    return thinned;
}

/**
 * The trailing run of a combined series that counted the same characters as its
 * last point.
 *
 * `combineSeries` holds a character out until its first reading, so an earlier
 * point with fewer `contributors` is a smaller account, not a poorer one:
 * subtracting it from today's total reads a newly recorded character's whole
 * balance as growth. Contributors only ever grow, so the run is contiguous.
 * Points with no `contributors` field (a single character's plain series) are
 * all comparable.
 *
 * @param {Array<{t: number, total: number, contributors?: number}>} points - Combined series, oldest first
 * @returns {Array<Object>} The suffix covering the same characters as the last point
 */
export function comparableSegment(points) {
    if (!Array.isArray(points) || points.length === 0) return [];
    const count = points[points.length - 1].contributors;
    if (count === undefined) return points;

    let start = points.length - 1;
    while (start > 0 && points[start - 1].contributors === count) start -= 1;
    return start === 0 ? points : points.slice(start);
}

/**
 * What a series did over the last `windowMs`.
 *
 * Only the part of the series that counted the same characters as its latest
 * point is compared (see `comparableSegment`); `spanMs` is how far back that
 * comparison actually reaches.
 *
 * The baseline is the last point at or before the window opens rather than the
 * first point inside it — a character recorded hourly and then not touched for
 * a week has no point inside a 24-hour window at all, and comparing the latest
 * point against itself would report a flat line where the honest answer is
 * "nothing has changed since the last reading".
 *
 * @param {Array<{t: number, total: number}>} points - Series, oldest first
 * @param {number} windowMs - How far back the window opens
 * @param {number} [now] - Clock, injectable for tests
 * @returns {{delta: number, percent: number|null, from: number, to: number, spanMs: number}|null}
 *   Null when there is nothing to compare against
 */
export function windowChange(points, windowMs, now = Date.now()) {
    const comparable = comparableSegment(points);
    if (comparable.length < 2) return null;

    const last = comparable[comparable.length - 1];
    const cutoff = now - windowMs;

    let base = null;
    for (const point of comparable) {
        if (point.t <= cutoff) base = point;
    }
    if (!base) base = comparable[0];
    if (base === last || base.t >= last.t) return null;

    const delta = last.total - base.total;
    return {
        delta,
        percent: base.total ? (delta / base.total) * 100 : null,
        from: base.total,
        to: last.total,
        spanMs: last.t - base.t,
    };
}

/**
 * What a queue snapshot still implies about a character, given the clock.
 *
 * Same projection `queue-alerts.js` makes, and it inherits the same limits: a
 * snapshot is taken when you switch *away*, so a character queued from another
 * browser, or one that ran out early, is not visible here. `stale` marks the
 * snapshots too old for the projection to mean anything at all.
 *
 * @param {Object|null} snapshot - A `queueSnapshot_<id>` value
 * @param {number} [now] - Clock, injectable for tests
 * @param {number} [seenAt] - This device's last look at the queue, which dates the offline hour cap
 * @param {boolean} [capTrusted] - Whether the offline cap may be applied (`offlineCapTrusted`)
 * @returns {{state: string, remainingSeconds: number|null, stale: boolean, ageMs: number|null, atLeast?: boolean,
 *   offlineCap?: boolean, probably?: boolean, longestLeft?: number}} State is `unknown`, `idle`, `busy`, `endless`, `overdue` (enhancing past its estimate) or `untimed`
 *   (counted work with no time estimate); `longestLeft` is the most an `overdue` queue can still take, in seconds; `offlineCap` marks a queue the offline hour cap ends (an `idle` one stopped there, not finished)
 */
export function queueState(snapshot, now = Date.now(), seenAt = 0, capTrusted = false) {
    if (!snapshot || !Number.isFinite(snapshot.timestamp)) {
        return { state: 'unknown', remainingSeconds: null, stale: false, ageMs: null };
    }

    const ageMs = now - snapshot.timestamp;
    const stale = ageMs > STALE_SNAPSHOT_MS;
    const {
        seconds: remaining,
        isLowerBound,
        offlineStopSeconds,
        pastEstimate,
        longestLeft,
        probablyFinished,
    } = queueTimeLeft(snapshot, ageMs / 1000, seenAt, capTrusted);
    const capped = offlineStopSeconds !== undefined ? { offlineCap: true } : {};

    // Untimed work (a counted fight) makes the timed total a lower bound: `atLeast`
    if (remaining > 0) {
        return { state: 'busy', remainingSeconds: remaining, stale, ageMs, atLeast: isLowerBound, ...capped };
    }
    // A lower bound that has run to zero says nothing known is left, not that the queue ended
    if (isLowerBound) return { state: 'untimed', remainingSeconds: null, stale, ageMs };
    // An enhancing run past its average may still be going, so it is not idle
    if (pastEstimate) return { state: 'overdue', remainingSeconds: null, longestLeft, stale, ageMs };
    if (snapshot.hasInfiniteAction) return { state: 'endless', remainingSeconds: null, stale, ageMs };
    // Past an enhancing run's likely end: idle, as the alert has it, but not surely
    const likely = probablyFinished ? { probably: true } : {};
    return { state: 'idle', remainingSeconds: 0, stale, ageMs, ...capped, ...likely };
}

/**
 * One row per character, richest first.
 *
 * @param {Object} input - Everything gathered
 * @param {Array<string>} input.ids - Every character id found
 * @param {Object<string, Array<Object>>} input.seriesById - Networth series per character
 * @param {Object<string, Object>} input.snapshotsById - Queue snapshots per character
 * @param {Object<string, string>} input.namesById - Known names
 * @param {Object<string, string>} [input.modesById] - Known game modes
 * @param {string|null} input.currentId - Who is logged in
 * @param {Object<string, number>} [input.seenById] - This device's last look at each queue (`queueSeen_<id>`)
 * @param {boolean} [input.capTrusted] - Whether the offline cap may be applied (`offlineCapTrusted`)
 * @param {number} [input.now] - Clock, injectable for tests
 * @returns {Array<Object>} Rows with id, name, mode, modeGroup, networth, lastSeen, queue, isCurrent
 */
export function summarizeCharacters({
    ids,
    seriesById,
    snapshotsById,
    namesById,
    modesById,
    currentId,
    seenById = {},
    capTrusted = false,
    now = Date.now(),
}) {
    const rows = ids.map((id) => {
        const series = seriesById?.[id] || [];
        const last = series.length ? series[series.length - 1] : null;
        const snapshot = snapshotsById?.[id] || null;

        const seenAt = Math.max(last?.t || 0, snapshot?.timestamp || 0) || null;

        return {
            id,
            name: namesById?.[id] || snapshot?.characterName || `Character ${id}`,
            named: Boolean(namesById?.[id] || snapshot?.characterName),
            mode: modesById?.[id] || null,
            modeGroup: modeGroup(modesById?.[id]),
            networth: last ? last.total : null,
            networthAt: last ? last.t : null,
            lastSeen: seenAt,
            points: series.length,
            queue: queueState(snapshot, now, Number(seenById?.[id]) || 0, capTrusted),
            isCurrent: id === currentId,
        };
    });

    // Richest first, but whoever is logged in leads — it is the one row the
    // reader can check against the game itself
    rows.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || (b.networth ?? -1) - (a.networth ?? -1));
    return rows;
}

/**
 * The account's networth split by game mode.
 *
 * Standard and Iron Cow economies do not mix, so no total, trend or change is
 * ever taken across two modes. A character whose mode is not recorded yet is a
 * group of its own (`unknown`), last, and is never guessed into either side.
 *
 * @param {Array<Object>} characters - From `summarizeCharacters`
 * @param {Object<string, Array<Object>>} seriesById - Networth series per shown character
 * @param {number} now - Clock
 * @returns {Array<Object>} `{group, label, ids, total, counted, combined, trend, changes}` per group; `total` is
 *   null when no character in the group has a networth history
 */
export function groupByMode(characters, seriesById, now) {
    const order = new Map();
    for (const character of characters) {
        const group = character.modeGroup || MODE_UNKNOWN;
        if (!order.has(group)) order.set(group, []);
        order.get(group).push(character);
    }
    const rank = (group) => (group === MODE_STANDARD ? 0 : group === MODE_IRONCOW ? 1 : group === MODE_UNKNOWN ? 3 : 2);
    return [...order.entries()]
        .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
        .map(([group, members]) => {
            const counted = members.filter((character) => Number.isFinite(character.networth));
            const groupSeries = {};
            for (const character of members) groupSeries[character.id] = seriesById?.[character.id] || [];
            const full = combineSeries(groupSeries, { maxPoints: Infinity });
            return {
                group,
                label: modeGroupLabel(group),
                ids: members.map((character) => character.id),
                counted: counted.length,
                total: counted.length ? counted.reduce((sum, character) => sum + character.networth, 0) : null,
                combined: downsample(full, MAX_COMBINED_POINTS),
                trend: downsample(comparableSegment(full), MAX_COMBINED_POINTS),
                changes: { day: windowChange(full, DAY_MS, now), week: windowChange(full, 7 * DAY_MS, now) },
            };
        });
}

/** The gathered account, and when it was gathered */
let cached = null;
let inFlight = null;

/** Why the last read failed, so the panel can say so instead of "Reading…" forever */
let lastFailure = null;

/** One toast per session, not one per refresh — see `noteFailure` */
let warned = false;

/**
 * Say once that storage would not answer.
 *
 * Everything in this module was console-only, which for a panel that reads on a
 * timer is the worst of both: the console fills with the same line every minute
 * and the panel sits on "Reading the account…" saying nothing. So the panel is
 * told (via `accountReadFailure`) and the player is told once — a second toast
 * about the same broken database is noise, and the refresh that produced it runs
 * every sixty seconds.
 *
 * @param {string} what - Which operation failed, for the console line
 * @param {Error} error - What went wrong
 */
function noteFailure(what, error) {
    lastFailure = error?.message || String(error);
    console.error(`[AccountData] ${what}:`, error);
    if (warned) return;
    warned = true;
    const message =
        'Toollennium could not read your characters from storage — the Account panel will be empty or out of date. ' +
        'Reload the page; if it keeps happening, run Toolasha.debug.storage() in the console.';
    const logEntry = recordReloadPrompt({
        source: 'account-read-failure',
        kind: 'recovery',
        message,
        records: ['Account characters'],
        characterId: dataManager.getCurrentCharacterId?.() ?? null,
    });
    showToast(message, { kind: 'error', onClose: () => logEntry.settle('dismissed') });
}

/**
 * Why the last read failed, for the panel to show in place of a spinner.
 * @returns {string|null} The failure, or null when the last read was fine
 */
export function accountReadFailure() {
    return lastFailure;
}

/**
 * Forget that anything failed. For tests — a session does not get a second
 * chance at "once per session".
 */
export function resetAccountReadFailure() {
    lastFailure = null;
    warned = false;
}

/**
 * Note the name of whoever is logged in, so the other characters can be named
 * later.
 *
 * Nothing else on the account stores a name against an id except the queue
 * snapshot, and that only exists for characters you have switched *away* from
 * since the feature shipped. Writing one line per login fills the gap for every
 * character you actually play.
 *
 * @returns {Promise<void>}
 */
export async function rememberCurrentCharacter() {
    try {
        const id = dataManager.getCurrentCharacterId();
        const name = dataManager.getCurrentCharacterName();
        if (!id || !name) return;

        // One read-change-write of the stored map: this record is shared by every tab (and synced), so two
        // characters logging in at once must each add their own name to what is stored rather than one
        // overwriting the map the other read
        await storage.update(
            NAMES_KEY,
            (stored) => {
                const names = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
                if (names[id] === name) return undefined;
                return { ...names, [id]: name };
            },
            SETTINGS_STORE
        );
    } catch (error) {
        // Same database, same one-per-session notice: a name that cannot be
        // written is the first sign of the read that is about to fail too
        noteFailure('Could not record the character name', error);
    }
}

/**
 * Read every character's residue out of storage.
 *
 * @param {number} [now] - Clock, injectable for tests
 * @returns {Promise<Object>} `{at, currentId, characters, modeGroups, briefings, hiddenCount}`; hidden characters
 *   are in none of them
 */
export async function readAccount(now = Date.now()) {
    // The game sends the character id as a number; every key in storage carries it as text. Left as it
    // came, the logged-in character was a second member of the account beside its own stored rows
    const rawId = dataManager.getCurrentCharacterId();
    const currentId = rawId == null || rawId === '' ? null : String(rawId);

    const [networthKeys, queueValues, lootKeys, settingsKeys] = await Promise.all([
        storage.getAllKeys(NETWORTH_STORE),
        storage.getAll(QUEUE_STORE),
        storage.getAllKeys(LOOT_STORE),
        storage.getAllKeys(SETTINGS_STORE),
    ]);

    // Enumerate from every recorder, so a character that only ever had one of
    // them switched on is still an account member
    const ids = new Set([
        ...idsFromKeys(networthKeys, NETWORTH_PREFIX),
        ...idsFromRecordKeys(networthKeys, `${NETWORTH_RECORD_PREFIX}_`),
        ...idsFromKeys(Object.keys(queueValues), QUEUE_PREFIX),
        ...idsFromKeys(lootKeys, LOOT_PREFIX),
        ...idsFromRecordKeys(lootKeys, `${LOOT_RECORD_PREFIX}_`),
        ...idsFromKeys(settingsKeys, TRADE_PREFIX),
        ...idsFromKeys(settingsKeys, BRIEFING_PREFIX),
    ]);
    if (currentId) ids.add(currentId);

    const snapshotsById = {};
    for (const snapshot of Object.values(queueValues)) {
        if (snapshot?.characterId) snapshotsById[snapshot.characterId] = normalizeLegacySnapshot(snapshot);
    }

    const namesById = (await storage.get(NAMES_KEY, SETTINGS_STORE, {})) || {};

    // The logged-in character's mode is the game's own word, whatever is stored for it
    const modesById = await readAccountModes();
    const liveMode = dataManager.getCurrentCharacterGameMode?.();
    if (currentId && typeof liveMode === 'string' && liveMode) modesById[currentId] = liveMode;

    const allSeries = {};
    for (const id of ids) {
        allSeries[id] = await readSeries(networthKeys, id);
    }

    // Hidden by hand, and not played since. Told by the character's own newest reading (a networth point
    // `t`, the queue snapshot's `timestamp`, or this device's last look at an unchanged queue), never by when a row was written here. The logged-in
    // character is never hidden. A failed read answers nobody, so everyone shows
    const hiddenAt = await readHiddenCharacters();
    const hiddenIds = [];
    const shownIds = [];
    for (const id of ids) {
        const series = allSeries[id] || [];
        const activityAt = Math.max(
            series.length ? series[series.length - 1].t || 0 : 0,
            snapshotsById[id]?.timestamp || 0,
            Number(queueValues[`${QUEUE_SEEN_PREFIX}${id}`]?.seenAt) || 0
        );
        if (id !== currentId && isHiddenNow(hiddenAt, id, activityAt)) hiddenIds.push(id);
        else shownIds.push(id);
    }
    const hiddenSet = new Set(hiddenIds);
    const seriesById = {};
    const seenById = {};
    for (const id of shownIds) {
        seriesById[id] = allSeries[id];
        seenById[id] = Number(queueValues[`${QUEUE_SEEN_PREFIX}${id}`]?.seenAt) || 0;
    }

    const characters = summarizeCharacters({
        ids: shownIds,
        seriesById,
        snapshotsById,
        namesById,
        modesById,
        currentId,
        seenById,
        capTrusted: offlineCapTrusted(),
        now,
    });

    return {
        at: now,
        currentId,
        characters,
        // Totals, trends and changes per game mode, never across two. The day/week figures are read off the
        // full series: thinning it for the chart drops the point just before the window opens
        modeGroups: groupByMode(characters, seriesById, now),
        // Read off the key list already in hand rather than with a scan of its
        // own — a snapshot lives in the settings store beside everything else
        // keyed per character
        briefings: await readSnapshotsFromKeys(
            settingsKeys.filter(
                (key) =>
                    !(
                        typeof key === 'string' &&
                        key.startsWith(BRIEFING_PREFIX) &&
                        hiddenSet.has(key.slice(BRIEFING_PREFIX.length))
                    )
            )
        ),
        // How many were left out of the list and every figure above, for the panels to say so
        hiddenCount: hiddenIds.length,
    };
}

/**
 * The account as last read, without reading it again.
 * @returns {Object|null} Null until the first read lands
 */
export function cachedAccount() {
    return cached;
}

/**
 * Read the account if what we have has gone off.
 *
 * Never awaited by the panel: a redraw on a three-second timer has no business
 * blocking on a dozen IndexedDB reads, and the next redraw shows the result.
 * Concurrent callers share the one read in flight.
 *
 * @param {number} [ttlMs] - How old is too old
 * @returns {Promise<Object|null>} The account, or null if the read failed
 */
export async function refreshAccount(ttlMs = CACHE_TTL_MS) {
    if (cached && Date.now() - cached.at < ttlMs) return cached;
    if (inFlight) {
        if (!(ttlMs <= 0)) return inFlight;
        // A forced read follows a change to what is stored (a hide, a Show): a read already under way may have
        // listed the keys before it, and its answer would be installed as the fresh one. Let it finish, then read again
        await inFlight;
        if (inFlight) return inFlight;
    }

    // A clear during the read (a character switch) must not let this run's
    // result reinstall itself — its currentId belongs to the departed
    // character, and the Needs-attention card cross-joins it with live facts
    const generation = readGeneration;
    inFlight = (async () => {
        try {
            const account = await readAccount();
            if (generation !== readGeneration) return cached;
            cached = account;
            lastFailure = null;
            return cached;
        } catch (error) {
            if (generation !== readGeneration) return cached;
            noteFailure('Could not read the account', error);
            return cached;
        } finally {
            inFlight = null;
        }
    })();

    return inFlight;
}

let readGeneration = 0;

/** Forget what was read, so the next refresh goes to storage. */
export function clearAccountCache() {
    cached = null;
    readGeneration += 1;
}
