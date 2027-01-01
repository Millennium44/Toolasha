/**
 * Guild XP Tracker
 * Records guild-level and per-member XP over time via WebSocket messages.
 * Stores history in IndexedDB for XP/hr rate calculations.
 *
 * Data sources:
 * - character_initialized (via dataManager) — initial snapshot on login
 * - guild_updated — guild total XP changes
 * - guild_characters_updated — per-member XP changes
 * - leaderboard_updated (category: guild) — XP for all guilds on the guild leaderboard,
 *   kept in one account-wide record (`guildLeaderboardXP`), guild or no guild
 */

import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import storage from '../../core/storage.js';
import config from '../../core/config.js';
import performanceMonitor from '../../utils/performance-monitor.js';
import { onSyncPullApplied, registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { foldXPSeriesForPull } from '../../utils/xp-series-sync.js';
import { runInBackground } from '../../utils/background-work.js';
import { createRevisionGate } from '../../utils/leaderboard-revision.js';
import { setScheduleHourOffset } from './guild-trial-schedule.js';
import { noteServerTime, recordIdleCheck, resetIdleWeekState } from './guild-idle-week.js';
import { loadoutIdChanges, signupFieldsFromGuildChar, signupFieldsFromUpdate } from './guild-trial-signups.js';
import { nameMap } from './name-key.js';

const STORE_NAME = 'guildHistory';
/**
 * The global guild leaderboard's series, one record for the whole account.
 * Outside the `guildXP_` prefix on purpose: a guild named after the key must
 * not be able to land on it, and the prefix matcher must not claim it.
 */
const LEADERBOARD_KEY = 'guildLeaderboardXP';
/** The guild leaderboard's own refresh cadence, as the panel states */
const LEADERBOARD_REFRESH_MS = 20 * 60 * 1000;
const WINDOW_10M = 10 * 60 * 1000;
const WINDOW_1H = 60 * 60 * 1000;
const WINDOW_1D = 24 * 60 * 60 * 1000;
const WINDOW_1W = 7 * 24 * 60 * 60 * 1000;

/**
 * Guild level experience table (same thresholds as skill levels).
 * Hardcoded because initClientData may not expose guild-specific thresholds.
 */
const LEVEL_EXPERIENCE_TABLE = [
    0, 33, 76, 132, 202, 286, 386, 503, 637, 791, 964, 1159, 1377, 1620, 1891, 2192, 2525, 2893, 3300, 3750, 4247, 4795,
    5400, 6068, 6805, 7618, 8517, 9508, 10604, 11814, 13151, 14629, 16262, 18068, 20064, 22271, 24712, 27411, 30396,
    33697, 37346, 41381, 45842, 50773, 56222, 62243, 68895, 76242, 84355, 93311, 103195, 114100, 126127, 139390, 154009,
    170118, 187863, 207403, 228914, 252584, 278623, 307256, 338731, 373318, 411311, 453030, 498824, 549074, 604193,
    664632, 730881, 803472, 882985, 970050, 1065351, 1169633, 1283701, 1408433, 1544780, 1693774, 1856536, 2034279,
    2228321, 2440088, 2671127, 2923113, 3197861, 3497335, 3823663, 4179145, 4566274, 4987741, 5446463, 5945587, 6488521,
    7078945, 7720834, 8418485, 9176537, 10000000, 11404976, 12904567, 14514400, 16242080, 18095702, 20083886, 22215808,
    24501230, 26950540, 29574787, 32385721, 35395838, 38618420, 42067584, 45758332, 49706603, 53929328, 58444489,
    63271179, 68429670, 73941479, 79829440, 86117783, 92832214, 100000000, 114406130, 130118394, 147319656, 166147618,
    186752428, 209297771, 233962072, 260939787, 290442814, 322702028, 357968938, 396517495, 438646053, 484679494,
    534971538, 589907252, 649905763, 715423218, 786955977, 865044093, 950275074, 1043287971, 1144777804, 1255500373,
    1376277458, 1508002470, 1651646566, 1808265285, 1979005730, 2165114358, 2367945418, 2588970089, 2829786381,
    3092129857, 3377885250, 3689099031, 4027993033, 4396979184, 4798675471, 5235923207, 5711805728, 6229668624,
    6793141628, 7406162301, 8073001662, 8798291902, 9587056372, 10444742007, 11377254401, 12390995728, 13492905745,
    14690506120, 15991948361, 17406065609, 18942428633, 20611406335, 22424231139, 24393069640, 26531098945, 28852589138,
    31372992363, 34109039054, 37078841860, 40302007875, 43799759843, 47595067021, 51712786465, 56179815564, 61025256696,
    66280594953, 71979889960, 78159982881, 84860719814, 92125192822, 100000000000,
];

// ─── History compaction helpers ──────────────────────────────────────────────
// Same compaction rules as src/features/skills/xp-tracker.js

/**
 * Normalize a member's inactiveTime from guild sharable data.
 * The game sends Go's zero time (0001-01-01T00:00:00Z) for members who are
 * NOT idle — a truthy string that must not count as a real timestamp.
 * @param {string|null|undefined} value
 * @returns {string|null} The timestamp, or null when the member isn't idle
 */
export function parseInactiveTime(value) {
    if (!value) return null;
    const t = new Date(value).getTime();
    return Number.isFinite(t) && t > 0 ? value : null;
}

/**
 * Append an XP data point to a history array, compacting as needed.
 * @param {Array} arr - Existing history array (mutated in place)
 * @param {{t: number, xp: number}} d - New data point
 */
export function pushXP(arr, d) {
    const last = arr[arr.length - 1];
    if (last) {
        if (d.xp < last.xp) return; // XP should never decrease
        // The leaderboard refreshes on its own 20-minute cycle, so opening the
        // panel again inside that window serves the very same snapshot. Storing
        // it puts two identical readings at the end of the history, and a rate
        // measured across those is zero — which is why every XP/h column went
        // blank after a few clicks around the leaderboard, while the own guild
        // (fed by guild_updated, whose XP really does move) kept working.
        //
        // A flat reading is only recorded once the window has passed, where it
        // means the guild genuinely earned nothing rather than that nothing was
        // asked.
        if (d.xp === last.xp && d.t - last.t < LEADERBOARD_REFRESH_MS) return;
    }
    arr.push(d);

    if (arr.length <= 2) return;

    // Rule 1: within the last 10 minutes, keep only first + last
    let recentLength = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
        if (d.t - arr[i].t <= WINDOW_10M) {
            recentLength++;
        } else {
            break;
        }
    }
    if (recentLength > 2) {
        arr.splice(arr.length - recentLength + 1, recentLength - 2);
    }

    // Rule 2: collapse consecutive same-XP entries within 1 hour
    let sameLength = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].xp === d.xp && d.t - arr[i].t <= WINDOW_1H) {
            sameLength++;
        } else {
            break;
        }
    }
    if (sameLength > 1) {
        arr.splice(arr.length - sameLength, sameLength - 1);
    }

    // Rule 3: drop entries older than 1 week, except the one before the
    // newest — another guild is read only when the leaderboard is opened, and
    // opened less than weekly it would otherwise never hold two readings
    let oldLength = 0;
    for (let i = 0; i < arr.length - 2; i++) {
        if (d.t - arr[i].t > WINDOW_1W) {
            oldLength++;
        } else {
            break;
        }
    }
    if (oldLength > 0) {
        arr.splice(0, oldLength);
    }
}

/**
 * Filter history to entries within a time interval from now.
 * @param {Array} arr - History array
 * @param {number} interval - Window in ms
 * @returns {Array}
 */
function inLastInterval(arr, interval) {
    const now = Date.now();
    const result = [];
    for (let i = arr.length - 1; i >= 0; i--) {
        if (now - arr[i].t <= interval) {
            result.unshift(arr[i]);
        } else {
            break;
        }
    }
    return result;
}

/**
 * Keep at most one entry per interval (for chart resolution).
 * @param {Array} arr - History array
 * @param {number} interval - Minimum gap between kept entries
 * @returns {Array}
 */
function keepOneInInterval(arr, interval) {
    const filtered = [];
    for (let i = arr.length - 1; i >= 0; i--) {
        if (filtered.length === 0) {
            filtered.unshift(arr[i]);
        } else if (filtered[0].t - arr[i].t >= interval) {
            filtered.unshift(arr[i]);
        } else if (i === 0) {
            filtered.unshift(arr[i]);
        }
    }
    return filtered;
}

/**
 * Drop readings that only repeat the one before them, healing a history
 * recorded before duplicates were rejected.
 * @param {Array} arr - [{t, xp}, ...]
 * @returns {Array} The same samples with uninformative repeats removed
 */
export function dropFlatRepeats(arr) {
    if (!Array.isArray(arr) || arr.length < 2) return arr || [];
    const out = [arr[0]];
    for (let i = 1; i < arr.length; i++) {
        const last = out[out.length - 1];
        if (arr[i].xp === last.xp && arr[i].t - last.t < LEADERBOARD_REFRESH_MS) continue;
        out.push(arr[i]);
    }
    return out;
}

/**
 * Apply pushXP's admission rules to a series assembled from more than one
 * source: oldest first, no sample below an earlier kept one (XP never
 * decreases; there is no reset rule), no flat repeat inside the refresh window.
 * @param {Array<{t: number, xp: number}>} arr - Samples in any order
 * @returns {Array<{t: number, xp: number}>} A fresh, admissible series
 */
export function normalizeXPSeries(arr) {
    const sorted = [...arr].sort((a, b) => a.t - b.t);
    const kept = [];
    for (const sample of sorted) {
        const last = kept[kept.length - 1];
        if (last && sample.xp < last.xp) continue;
        kept.push(sample);
    }
    return dropFlatRepeats(kept);
}

/**
 * Calculate XP/hr between two data points.
 * @param {{t: number, xp: number}} prev
 * @param {{t: number, xp: number}} cur
 * @param {number} [minSpanMs] - The least time the source can have taken to move
 * @returns {number} XP per hour
 */
function calcXPH(prev, cur, minSpanMs = 0) {
    if (cur.t <= prev.t) return 0;
    const tDeltaMs = Math.max(cur.t - prev.t, minSpanMs);
    return ((cur.xp - prev.xp) / tDeltaMs) * 3600000;
}

// ─── Stats calculation ──────────────────────────────────────────────────────

/**
 * Compute XP/hr stats for a history array.
 * @param {Array} arr - [{t, xp}, ...]
 * @param {number} [minSpanMs] - The least time the source can have taken to move, for a board that refreshes
 * @returns {{lastXPH: number, lastHourXPH: number, lastDayXPH: number, lastSpanMs: number,
 *   hourSpanMs: number, daySpanMs: number, chart: Array}} A span of 0 means that rate could not be measured, not that it is zero
 */
export function calcStats(arr, minSpanMs = 0) {
    const empty = { lastXPH: 0, lastHourXPH: 0, lastDayXPH: 0, lastSpanMs: 0, hourSpanMs: 0, daySpanMs: 0, chart: [] };
    if (!arr || arr.length < 2) return empty;

    // Last XP/h (between last two entries)
    const lastXPH = calcXPH(arr[arr.length - 2], arr[arr.length - 1], minSpanMs);

    // Last hour XP/h
    const last1h = inLastInterval(arr, WINDOW_1H);
    const lastHourXPH = last1h.length >= 2 ? calcXPH(last1h[0], last1h[last1h.length - 1], minSpanMs) : 0;

    // Last day XP/h
    const last1d = inLastInterval(arr, WINDOW_1D);
    const lastDayXPH = last1d.length >= 2 ? calcXPH(last1d[0], last1d[last1d.length - 1], minSpanMs) : 0;

    // Chart: weekly data at 10m resolution
    const last1w = inLastInterval(arr, WINDOW_1W);
    const chartData = keepOneInInterval(last1w, WINDOW_10M);
    const chart = [];
    for (let i = 1; i < chartData.length; i++) {
        const prev = chartData[i - 1];
        const cur = chartData[i];
        chart.push({
            t: cur.t,
            tD: cur.t - prev.t,
            xpH: calcXPH(prev, cur, minSpanMs),
        });
    }

    const spanOf = (prev, cur) => (cur.t > prev.t ? Math.max(cur.t - prev.t, minSpanMs) : 0);
    const lastSpanMs = spanOf(arr[arr.length - 2], arr[arr.length - 1]);
    const hourSpanMs = last1h.length >= 2 ? spanOf(last1h[0], last1h[last1h.length - 1]) : 0;
    const daySpanMs = last1d.length >= 2 ? spanOf(last1d[0], last1d[last1d.length - 1]) : 0;

    return { lastXPH, lastHourXPH, lastDayXPH, lastSpanMs, hourSpanMs, daySpanMs, chart };
}

/**
 * Where an XP total sits on the guild level curve.
 *
 * The table is indexed from level 1 at zero XP, so the index of the first
 * threshold the total has not reached *is* the current level — a guild with 33
 * XP has crossed index 1 and is level 2, and a guild with none is level 1.
 *
 * @param {number} xp - Total guild XP
 * @returns {{level: number, currentXP: number, nextLevelXP: number|null, xpToNext: number|null}}
 */
export function guildLevelFromXP(xp) {
    const total = Number.isFinite(xp) ? xp : 0;
    const nextIndex = LEVEL_EXPERIENCE_TABLE.findIndex((threshold) => total < threshold);

    // Past the end of the table there is no next level to work towards
    if (nextIndex < 0) {
        return { level: LEVEL_EXPERIENCE_TABLE.length, currentXP: total, nextLevelXP: null, xpToNext: null };
    }

    const nextLevelXP = LEVEL_EXPERIENCE_TABLE[nextIndex];
    return { level: nextIndex, currentXP: total, nextLevelXP, xpToNext: nextLevelXP - total };
}

/**
 * Calculate time to next guild level.
 * @param {number} currentXP - Current guild XP
 * @param {number} xpPerHour - Current XP/hr rate
 * @returns {number|null} Milliseconds to next level, or null if cannot calculate
 */
function calcTimeToLevel(currentXP, xpPerHour) {
    if (xpPerHour <= 0) return null;

    // Strict `<` (not `<=`) so that landing exactly on a threshold (just leveled up) finds the
    // NEXT level's threshold instead of returning the just-reached one, which has 0 XP remaining.
    const nextLvlIndex = LEVEL_EXPERIENCE_TABLE.findIndex((xp) => currentXP < xp);
    if (nextLvlIndex < 0) return null;

    const xpTillLevel = LEVEL_EXPERIENCE_TABLE[nextLvlIndex] - currentXP;
    if (xpTillLevel <= 0) return null;

    return (xpTillLevel / xpPerHour) * 3600000;
}

// ─── Next level-earned member slot (+1) ──────────────────────────────────────
// MWI grants +1 base member slot every GUILD_LEVELS_PER_MAX_MEMBER guild levels
// (Guild Hall capacity is a separate, independent bonus and is not modeled here).

const GUILD_LEVELS_PER_MAX_MEMBER = 3;
// A rate is only trusted as "stable" once the two sample points span at least this fraction
// of the window they were drawn from — two points a few minutes apart inside a 24h window
// would otherwise extrapolate to a wildly misleading hourly rate.
const MIN_STABLE_SAMPLE_FRACTION = 0.25;
/** The shortest span a time to next level is projected from, the one the member slot ETA accepts over an hour */
const MIN_ETA_SPAN_MS = WINDOW_1H * MIN_STABLE_SAMPLE_FRACTION;

/**
 * The native `levelExperienceTable` is indexed by level (index 0 unused, level 1 at
 * index 1); the local table above is indexed from level 1 at index 0. This is the
 * local table in native shape, for when initClientData is not at hand.
 */
const LEVEL_EXPERIENCE_TABLE_BY_LEVEL = [0, ...LEVEL_EXPERIENCE_TABLE];

/**
 * The next guild level that adds a level-earned +1 member slot.
 * @param {number} guildLevel - Current guild level
 * @returns {number} Target level (always > guildLevel, even if guildLevel is itself a boundary)
 */
export function calcNextMemberSlotLevel(guildLevel) {
    return GUILD_LEVELS_PER_MAX_MEMBER * (Math.floor(guildLevel / GUILD_LEVELS_PER_MAX_MEMBER) + 1);
}

/**
 * XP remaining to reach a target level via the native levelExperienceTable (indexed by level).
 * @param {number} currentXP
 * @param {number} targetLevel
 * @param {Array<number>|undefined} levelExperienceTable
 * @returns {number|null} null if the table has no entry for targetLevel
 */
export function calcXPRemainingForLevel(currentXP, targetLevel, levelExperienceTable) {
    const targetXP = levelExperienceTable?.[targetLevel];
    if (typeof targetXP !== 'number') return null;
    return Math.max(0, targetXP - currentXP);
}

/**
 * XP/hr rate over a window, but only if backed by a meaningfully-elapsed sample span —
 * not just two points that happen to both fall inside the window.
 * @param {Array<{t: number, xp: number}>} arr
 * @param {number} windowMs
 * @returns {number|null}
 */
export function calcStableRate(arr, windowMs) {
    const inWindow = inLastInterval(arr, windowMs);
    if (inWindow.length < 2) return null;

    const span = inWindow[inWindow.length - 1].t - inWindow[0].t;
    if (span < windowMs * MIN_STABLE_SAMPLE_FRACTION) return null;

    return calcXPH(inWindow[0], inWindow[inWindow.length - 1]);
}

/**
 * Resolve the best stable XP/hr rate: prefer a stable 24h rate, then a stable 1h rate.
 * @param {Array<{t: number, xp: number}>} arr
 * @returns {{rate: number, basis: '24h'|'1h'}|null}
 */
export function resolveStableRate(arr) {
    const daily = calcStableRate(arr, WINDOW_1D);
    if (daily !== null) return { rate: daily, basis: '24h' };

    const hourly = calcStableRate(arr, WINDOW_1H);
    if (hourly !== null) return { rate: hourly, basis: '1h' };

    return null;
}

/**
 * Compute ETA info for the next level-earned (+1) guild member slot.
 * @param {number} guildLevel - Current guild level
 * @param {number} currentXP - Current guild XP
 * @param {Array<{t: number, xp: number}>} xpHistory - Guild XP history
 * @param {Array<number>|undefined} levelExperienceTable - Native level->XP table
 * @returns {null|{targetLevel: number, xpRemaining: number, status: 'ok'|'zero-rate'|'collecting-data', etaMs?: number, rateBasis?: '24h'|'1h', rateValue?: number}}
 */
export function calcNextMemberSlotETA(guildLevel, currentXP, xpHistory, levelExperienceTable) {
    if (typeof guildLevel !== 'number' || typeof currentXP !== 'number') return null;

    const targetLevel = calcNextMemberSlotLevel(guildLevel);
    const xpRemaining = calcXPRemainingForLevel(currentXP, targetLevel, levelExperienceTable);
    if (xpRemaining === null) return null;

    const rateResult = resolveStableRate(xpHistory || []);
    if (!rateResult) {
        return { targetLevel, xpRemaining, status: 'collecting-data' };
    }
    if (rateResult.rate <= 0) {
        return { targetLevel, xpRemaining, status: 'zero-rate', rateBasis: rateResult.basis };
    }

    const etaMs = (xpRemaining / rateResult.rate) * 3600000;
    return { targetLevel, xpRemaining, status: 'ok', etaMs, rateBasis: rateResult.basis, rateValue: rateResult.rate };
}

// ─── Tracker class ──────────────────────────────────────────────────────────

/**
 * Drop the XP history of anybody no longer in the guild.
 *
 * Mutates the map it is given — it is the tracker's own and is about to be
 * written back — and returns who left, so the caller can say so.
 *
 * Only ever called against a **full** roster. The login snapshot carries every
 * member; `guild_characters_updated` has never been shown to, and pruning
 * against a message that turns out to be a delta would delete the guild. So the
 * routine refresh stays additive and a departure clears on the next load, which
 * is the same guarantee everything else stored here has.
 *
 * @param {Object<string, Array<Object>>} history - characterID → XP samples, mutated
 * @param {string[]} currentIds - The character ids the roster states
 * @returns {string[]} The ids that were dropped
 */
export function pruneDepartedMembers(history, currentIds) {
    if (!history || typeof history !== 'object') return [];
    // An empty roster is "not known" rather than "nobody is in this guild", and
    // pruning against it would empty the map on any message that arrived early
    if (!Array.isArray(currentIds) || !currentIds.length) return [];

    const current = new Set(currentIds.map(String));
    const departed = Object.keys(history).filter((id) => !current.has(String(id)));
    for (const id of departed) delete history[id];

    return departed;
}

/**
 * Two XP history maps folded into one, the second winning where they clash.
 *
 * Each map is `name → [{t, xp}]`. Per name the two series are unioned by
 * sample timestamp, the in-memory sample standing when both sides hold the
 * same instant, and the result is sorted by time. Nothing is compacted here:
 * the next `pushXP` tidies the tail, and a few extra samples are cheaper than
 * a rule that drops what another tab recorded. Series only one side knows —
 * a guild first seen on another tab's leaderboard, a member sampled before a
 * failed read — are kept rather than overwritten.
 * @param {Object<string, Array<{t: number, xp: number}>>} stored - As read from storage
 * @param {Object<string, Array<{t: number, xp: number}>>} memory - The fresher, in-memory map
 * @returns {Object<string, Array<{t: number, xp: number}>>} Merged map
 */
export function mergeXPHistories(stored, memory) {
    const base = stored && typeof stored === 'object' ? stored : {};
    const fresh = memory && typeof memory === 'object' ? memory : {};
    const out = nameMap();
    for (const name of new Set([...Object.keys(base), ...Object.keys(fresh)])) {
        const storedArr = Array.isArray(base[name]) ? base[name] : [];
        const memArr = Array.isArray(fresh[name]) ? fresh[name] : [];
        if (!storedArr.length) {
            out[name] = memArr;
            continue;
        }
        const byTime = new Map();
        for (const sample of storedArr) {
            if (sample && Number.isFinite(sample.t)) byTime.set(sample.t, sample);
        }
        for (const sample of memArr) {
            if (sample && Number.isFinite(sample.t)) byTime.set(sample.t, sample);
        }
        out[name] = [...byTime.values()].sort((a, b) => a.t - b.t);
    }
    return out;
}

/*
 * Registered so a cross-device sync PULL combines this record instead of
 * overwriting it. Registration runs at import time, which is long before the
 * earliest pull (the staggered startup pull, 20s+ after load), so the registry
 * is complete by the time sync consults it. See utils/sync-merge-registry.js.
 */

/**
 * The week rule of {@link pushXP}, over every series of a map: samples more
 * than a week behind their series' newest go, never the last two.
 * @param {Object<string, Array<{t: number, xp: number}>>} map - name → samples, oldest first
 * @returns {Object<string, Array<{t: number, xp: number}>>} The map, each series trimmed
 */
function trimXPHistoriesToWeek(map) {
    if (!map || typeof map !== 'object') return map;
    const out = nameMap();
    for (const [name, series] of Object.entries(map)) {
        if (!Array.isArray(series) || series.length <= 2) {
            out[name] = series;
            continue;
        }
        const newest = series[series.length - 1]?.t;
        let drop = 0;
        while (drop < series.length - 2 && newest - series[drop]?.t > WINDOW_1W) drop++;
        out[name] = drop > 0 ? series.slice(drop) : series;
    }
    return out;
}

/**
 * The upload's fold: the union, held to the week every device keeps — the union
 * alone kept every sample any device ever uploaded, in the gist, for good.
 * @param {Object} local - One side's map
 * @param {Object} incoming - The other's, winning a shared instant
 * @returns {Object} The merged map
 */
const mergeXPHistoriesForSync = (local, incoming) => trimXPHistoriesToWeek(mergeXPHistories(local, incoming));

/**
 * The pull's fold: only what can be news (see `utils/xp-series-sync.js`), so a
 * pull of samples this device has since thinned or aged out leaves it as it is.
 * @param {Object} local - This device's map
 * @param {Object} incoming - The gist's map
 * @returns {Object} The folded map
 */
const pullXPHistories = (local, incoming) =>
    foldXPSeriesForPull(local, incoming, { windowMs: WINDOW_1W, recentMs: WINDOW_10M, keepLast: 2 });

/**
 * The newest sample time anywhere in a map.
 * @param {Object<string, Array<{t: number}>>} map - name → samples
 * @returns {number} Epoch ms, or -Infinity for an empty map
 */
function newestSampleIn(map) {
    let newest = -Infinity;
    for (const series of Object.values(map || {})) {
        if (!Array.isArray(series)) continue;
        for (const sample of series) if (Number.isFinite(sample?.t) && sample.t > newest) newest = sample.t;
    }
    return newest;
}

/**
 * The member map's pull fold. A member series only the gist has is a member
 * who left — this device dropped them at its last login, which samples the
 * whole roster (`pruneDepartedMembers`) — unless it runs past this device's
 * newest sample, when it is someone who joined since.
 * @param {Object} local - This device's map
 * @param {Object} incoming - The gist's map
 * @returns {Object} The folded map
 */
const pullMemberXPHistories = (local, incoming) =>
    foldXPSeriesForPull(local, incoming, {
        windowMs: WINDOW_1W,
        recentMs: WINDOW_10M,
        keepLast: 2,
        acceptSeries: (series, mine) => newestSampleIn({ series }) > newestSampleIn(mine),
    });

registerSyncMerge({
    store: STORE_NAME,
    prefix: 'guildXP_',
    merge: mergeXPHistoriesForSync,
    pull: pullXPHistories,
    livePullSafe: (key) => guildXPTracker.takesPull(key),
    label: 'Guild XP history',
});
registerSyncMerge({
    store: STORE_NAME,
    prefix: 'memberXP_',
    merge: mergeXPHistoriesForSync,
    pull: pullMemberXPHistories,
    livePullSafe: (key) => guildXPTracker.takesPull(key),
    label: 'Guild member XP',
});
registerSyncMerge({
    store: STORE_NAME,
    key: LEADERBOARD_KEY,
    merge: mergeXPHistoriesForSync,
    pull: pullXPHistories,
    livePullSafe: (key) => guildXPTracker.takesPull(key),
    label: 'Guild leaderboard XP',
});

class GuildXPTracker {
    constructor() {
        this.initialized = false;
        this.ownGuildName = null;
        this.ownGuildID = null;
        /** The guild last left (name and id), until the next guild is joined; see `_onGuildLeft` */
        this.departedGuildName = null;
        this.departedGuildID = null;
        /** Guild object identity, separate from the member-derived ID while messages catch up. */
        this.guildSnapshotID = null;
        this.ownGuildLevel = null;
        this.guildCreatedAt = null;
        this.guildType = null;
        this.currentWeekStartAt = null;
        this.guildXPHistory = nameMap(); // own guild's name → [{t, xp}], from its own messages
        /** guildName → [{t, xp}] read off the global guild leaderboard, account-wide */
        this.leaderboardXPHistory = nameMap();
        this.memberXPHistory = {}; // characterID → [{t, xp}]
        this.memberMeta = {}; // characterID → {name, gameMode, joinTime, invitedBy, ...}
        /**
         * When the game last sent the roster `memberMeta` holds (epoch ms), or null when none is held.
         * Guildmates' actions arrive with the login snapshot and roster refreshes, not as they change, so the
         * idle list is as of this moment; see {@link getMemberListAt}. Memory only, cleared with the roster.
         */
        this.memberMetaAt = null;
        this.unregisterHandlers = [];
        /** @type {Set<function(string|null): void>} Subscribers told when the own guild name changes */
        this.ownGuildListeners = new Set();
        /** Called after member metadata, sign-ups or the current week are written; see {@link onMetaChanged} */
        this.metaListeners = new Set();
        /** One save chain per storage key, so read-merge-writes never interleave */
        this._saveChains = new Map();
        /** Keys with a write as-is asked for and not yet landed, by how many; see {@link takesPull} */
        this._overwriting = new Map();
        /** The newest leaderboard revision seen per board; the game drops an older one, so the tracker does too */
        this.revisionGate = createRevisionGate();
        /** History loads still in flight; see `_trackLoad` */
        this._loadsPending = 0;
        /** Bumped by `disable()`; a login load that started before it is for a character that is gone */
        this._epoch = 0;
    }

    /**
     * Turn a `storage.tryGet` probe into a history map, telling a failed read
     * apart from an absent one.
     *
     * A read that could not be made is not an empty history: taking it for one
     * and then writing it back is how a guild's week of samples used to vanish
     * over a dropped IndexedDB connection. On failure the caller's in-memory
     * map stands (the same record, kept), or an empty map when the key is a
     * record this tab has never held — which is safe only because every save
     * merges the stored map under memory first.
     * @param {{found: boolean, value: *}|null} probe - What `storage.tryGet` answered
     * @param {Object} memory - The map to keep when the read cannot be trusted
     * @param {string} key - Storage key, for the log line
     * @returns {Object} The stored map, `{}` when absent, or `memory` on failure
     */
    _resolveLoad(probe, memory, key) {
        if (probe === null) {
            console.warn(`[GuildXPTracker] ${key} could not be read; keeping the in-memory copy`);
            return nameMap(memory);
        }
        return nameMap(probe.found && probe.value && typeof probe.value === 'object' ? probe.value : null);
    }

    /**
     * Read a history map, keeping `memory` when the read cannot be trusted.
     * @param {string} key - Storage key
     * @param {Object} memory - The map to keep on a failed read
     * @returns {Promise<Object>} See `_resolveLoad`
     */
    async _loadMap(key, memory) {
        return this._resolveLoad(await storage.tryGet(key, STORE_NAME), memory, key);
    }

    /**
     * Persist a history map: re-read, merge what is stored under memory, write.
     *
     * Memory wins per sample, so the stored copy only ever grows from here —
     * samples another tab recorded, or that were written before a read failed,
     * survive. When storage cannot be read the write is refused rather than made
     * blind; the next save retries. Saves to one key run one at a time, in order.
     *
     * The merge is folded into `map` in place (it keeps its identity), so a
     * guild switch that swaps the field between queue and run does not merge the
     * wrong guild's record.
     * @param {string} key - Storage key
     * @param {Object} map - The live in-memory map for that key
     * @param {Object} [options]
     * @param {boolean} [options.overwrite=false] - Write the map as-is. For the
     *   intentional losses — a reset, a prune straight after a successful load.
     * @returns {Promise<boolean>} Whether a write was queued
     */
    _persist(key, map, { overwrite = false } = {}) {
        const run = async () => {
            try {
                if (!overwrite) {
                    const probe = await storage.tryGet(key, STORE_NAME);
                    if (probe === null) {
                        console.warn(`[GuildXPTracker] ${key} not saved: storage could not be read first`);
                        return false;
                    }
                    if (probe.found && probe.value && typeof probe.value === 'object') {
                        Object.assign(map, mergeXPHistories(probe.value, map));
                    }
                }
                // The write is debounced, and the probe above is only as fresh as the moment it ran: a sync pull
                // can store a copy in the seconds before this lands. The same merge runs again inside the
                // transaction that lands it, so that copy is folded in. An overwrite states its value outright.
                return await storage.set(
                    key,
                    map,
                    STORE_NAME,
                    false,
                    overwrite
                        ? {}
                        : {
                              fold: (stored, held) =>
                                  stored && typeof stored === 'object' ? mergeXPHistories(stored, held) : held,
                          }
                );
            } catch (error) {
                console.error(`[GuildXPTracker] Failed to save ${key}:`, error);
                return false;
            }
        };
        const chain = (this._saveChains.get(key) || Promise.resolve()).then(run, run);
        this._saveChains.set(key, chain);
        if (overwrite) {
            this._overwriting.set(key, (this._overwriting.get(key) || 0) + 1);
            void this._overwriteSettled(key, chain);
        }
        return chain;
    }

    /**
     * Count one write as-is out again once it has landed or failed.
     * @param {string} key - Storage key
     * @param {Promise<boolean>} write - The write, which never rejects
     * @returns {Promise<void>}
     */
    async _overwriteSettled(key, write) {
        await write;
        const left = (this._overwriting.get(key) || 1) - 1;
        if (left > 0) this._overwriting.set(key, left);
        else this._overwriting.delete(key);
    }

    /**
     * Whether a sync pull may write a history now without a reload. Saves fold what is stored, so a pulled copy
     * survives them; the exceptions are the writes as-is after a login and a reset, and a login still reading,
     * which makes one from what it read.
     * @param {string} key - Storage key
     * @returns {boolean} True when nothing here can write over the pulled copy
     */
    takesPull(key) {
        return this._loadsPending === 0 && !this._overwriting.has(key);
    }

    /**
     * Fold the histories a sync pull stored under the ones in memory, and redraw.
     * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
     * @returns {Promise<void>}
     */
    async _adoptPulled(written) {
        const keys = written?.[STORE_NAME] || [];
        const epoch = this._epoch;
        const held = [
            [`guildXP_${this.ownGuildName}`, this.ownGuildName ? this.guildXPHistory : null],
            [`memberXP_${this.ownGuildID}`, this.ownGuildID ? this.memberXPHistory : null],
            [LEADERBOARD_KEY, this.leaderboardXPHistory],
        ];
        let changed = false;
        for (const [key, map] of held) {
            if (!map || !keys.includes(key)) continue;
            const probe = await storage.tryGet(key, STORE_NAME);
            if (epoch !== this._epoch) return;
            if (!probe?.found || !probe.value || typeof probe.value !== 'object') continue;
            // Into the map itself: after a guild change it is no longer the one on screen, and harms nothing
            Object.assign(map, mergeXPHistories(probe.value, map));
            changed = true;
        }
        if (changed) this._notifyMetaChanged();
    }

    /** @returns {boolean} Whether XP history is being recorded (the `guildXPTracker` setting) */
    _recordsHistory() {
        return config.getSetting('guildXPTracker', true);
    }

    /**
     * Load the account-wide guild leaderboard series, folding stored under
     * memory so readings taken before the read finished are kept. A failed read
     * leaves memory as it is.
     * @returns {Promise<boolean>} Whether the read could be made
     */
    async _loadLeaderboardHistory() {
        const probe = await storage.tryGet(LEADERBOARD_KEY, STORE_NAME);
        const stored = this._resolveLoad(probe, this.leaderboardXPHistory, LEADERBOARD_KEY);
        const merged = mergeXPHistories(stored, this.leaderboardXPHistory);
        for (const [name, arr] of Object.entries(merged)) merged[name] = dropFlatRepeats(arr);
        this.leaderboardXPHistory = merged;
        return probe !== null;
    }

    /**
     * A guild's samples from both places they are recorded: its own messages
     * (`guildXPHistory`, the player's guild only) and the guild leaderboard.
     * @param {string} name - Guild name
     * The union is re-admitted under pushXP's rules: the leaderboard can serve a
     * cached snapshot older than a newer guild_updated sample, and two sources
     * each valid alone can disagree in order.
     * @returns {Array<{t: number, xp: number}>} Oldest first; a fresh array, empty when untracked
     */
    _seriesOf(name) {
        const own = this.guildXPHistory[name];
        const board = this.leaderboardXPHistory[name];
        if (!board?.length) return own ? normalizeXPSeries([...own]) : [];
        if (!own?.length) return normalizeXPSeries([...board]);
        return normalizeXPSeries(mergeXPHistories({ [name]: board }, { [name]: own })[name]);
    }

    /** @returns {Object<string, Array<{t: number, xp: number}>>} Every guild's combined series */
    _combinedHistories() {
        const out = nameMap();
        for (const name of new Set([...Object.keys(this.guildXPHistory), ...Object.keys(this.leaderboardXPHistory)])) {
            out[name] = this._seriesOf(name);
        }
        return out;
    }

    async initialize() {
        if (this.initialized) return;
        // No guildXPTracker gate here: the member metadata (sign-ups, roster) feeds
        // the trials features whatever the setting says, so the listeners always run
        // and only the XP history — its reads, samples and writes — checks the setting
        // through `_recordsHistory()`.

        // Bind handlers
        this._boundOnCharacterInit = (data) => this._onCharacterInit(data);
        // The socket the frame came in on rides along as `context`; see `_isStaleSocket`
        this._boundOnGuildUpdated = (data, context) => this._onGuildUpdated(data, context);
        this._boundOnMembersUpdated = (data, context) => this._onMembersUpdated(data, context);
        this._boundOnLeaderboardUpdated = (data, context) => this._onLeaderboardUpdated(data, context);

        // Register dataManager listener for init data
        dataManager.on('character_initialized', this._boundOnCharacterInit);
        this.unregisterHandlers.push(() => dataManager.off('character_initialized', this._boundOnCharacterInit));

        // Register WebSocket listeners
        webSocketHook.on('guild_updated', this._boundOnGuildUpdated);
        webSocketHook.on('guild_characters_updated', this._boundOnMembersUpdated);
        webSocketHook.on('leaderboard_updated', this._boundOnLeaderboardUpdated);
        this._boundOnTrialSignupUpdated = (data, context) => this._onTrialSignupUpdated(data, context);
        webSocketHook.on('guild_trial_signup_updated', this._boundOnTrialSignupUpdated);
        this.unregisterHandlers.push(() => {
            webSocketHook.off('guild_updated', this._boundOnGuildUpdated);
            webSocketHook.off('guild_characters_updated', this._boundOnMembersUpdated);
            webSocketHook.off('leaderboard_updated', this._boundOnLeaderboardUpdated);
            webSocketHook.off('guild_trial_signup_updated', this._boundOnTrialSignupUpdated);
        });

        // The setting can be flipped after startup, and the registry entry no longer follows
        // it, so nothing else would load the saved history when it comes back on
        const offSetting = config.onSettingChange?.('guildXPTracker', () => this._onHistorySettingChanged());
        if (typeof offSetting === 'function') this.unregisterHandlers.push(offSetting);

        // If character data already loaded, load the history — but not here.
        //
        // This reads a guild's whole XP history out of IndexedDB, adds a
        // reading to every member's series and writes the lot back. Nobody is
        // looking at any of it yet, and every feature after this one in the
        // registry was waiting for it: on a large guild it was six seconds of
        // the page not starting.
        //
        // `ready` is what keeps that safe. A guild_updated arriving before the
        // load finishes would otherwise append to an empty history and then be
        // overwritten by the load, so the handlers wait on it.
        if (dataManager.characterData) {
            this.ready = this._trackLoad(
                runInBackground('guildXPTracker', () => this._onCharacterInit(dataManager.characterData))
            );
        }

        this.initialized = true;
    }

    /**
     * Count a history load as pending until it settles, so the handlers wait
     * only while one is. A counter, not a flag: a character switch can start
     * a second load while the first is still in flight.
     * @param {Promise<*>} load - The load
     * @returns {Promise<*>} What the load resolves to
     */
    async _trackLoad(load) {
        this._loadsPending += 1;
        try {
            return await load;
        } finally {
            this._loadsPending -= 1;
        }
    }

    /**
     * Append the login snapshot's guild and member XP to the in-memory histories.
     * Touches no metadata; persisting is the caller's.
     * @param {Object} data - `init_character_data`
     * @param {number} [at] - When the XP in `data` was read (epoch ms), for a caller whose `data` is the live
     *   character data and not a login payload; defaults to the payload's own `currentTimestamp`
     * @param {number|null} [membersAt] - With `at`: when the member XP in `data` was read (the roster's own
     *   time). Members' XP moves only with a roster message, so it is as old as the roster, not as `at`.
     *   Not finite: the members are left unseeded. A member already sampled at or after it is skipped
     */
    _pushLoginSample(data, at, membersAt) {
        const guild = data?.guild;
        if (!guild?.name) return;
        const stated = data.currentTimestamp ? +new Date(data.currentTimestamp) : Date.now();
        const t = Number.isFinite(at) ? at : stated;

        // Record guild XP snapshot
        if (!this.guildXPHistory[guild.name]) {
            this.guildXPHistory[guild.name] = [];
        }
        pushXP(this.guildXPHistory[guild.name], { t, xp: guild.experience });

        // Record member XP snapshots
        const seeded = Number.isFinite(at);
        if (seeded && !Number.isFinite(membersAt)) return;
        const memberT = seeded ? membersAt : t;
        for (const [charId, guildChar] of Object.entries(data.guildCharacterMap || {})) {
            const held = this.memberXPHistory[charId];
            // A seed never goes behind (or on top of) a sample the series already ends with
            if (seeded && held?.length && memberT <= held[held.length - 1].t) continue;
            if (!held) {
                this.memberXPHistory[charId] = [];
            }
            pushXP(this.memberXPHistory[charId], { t: memberT, xp: guildChar.guildExperience });
        }
    }

    /**
     * The `guildXPTracker` setting changed. Turning it off needs nothing (every
     * sampling path checks it); turning it on loads the saved history for the current
     * guild so the display fills without waiting for the next update.
     *
     * Identity-guarded like the login load: a guild switch or the setting flipping
     * back while the reads are in flight discards the answer.
     * @returns {Promise<void>}
     */
    async _onHistorySettingChanged() {
        try {
            const name = this.ownGuildName;
            const id = this.ownGuildID;
            if (!this.initialized || !this._recordsHistory()) return;
            // Account-wide, so it loads for a player with no guild too
            await this._loadLeaderboardHistory();
            if (!name) return;

            const guildLoaded = await this._loadMap(`guildXP_${name}`, this.guildXPHistory);
            const membersLoaded = id ? await this._loadMap(`memberXP_${id}`, this.memberXPHistory) : null;
            if (this.ownGuildName !== name || this.ownGuildID !== id || !this._recordsHistory()) return;

            this.guildXPHistory = mergeXPHistories(guildLoaded, this.guildXPHistory);
            if (membersLoaded) this.memberXPHistory = mergeXPHistories(membersLoaded, this.memberXPHistory);

            // What `_onCharacterInit` would have recorded at login had tracking been on: seeded
            // from the current character data, for this guild only, so the display has a sample
            const current = dataManager.characterData;
            if (current?.guild?.name === name) {
                // Stamped now, not at the payload's login time: the data manager keeps the guild and member XP in
                // this object current, so it is today's XP, and dated at login it lands behind the session's own
                // samples (and on top of the login sample, whose time it shares)
                // The members' XP is as old as the roster that carried it: dated now, the next roster message
                // would spread hours of XP over the minutes since the switch
                this._pushLoginSample(current, Date.now(), this.getMemberListAt());
                this._persist(`guildXP_${name}`, this.guildXPHistory);
                if (id) this._persist(`memberXP_${id}`, this.memberXPHistory);
            }
        } catch (error) {
            console.error('[GuildXPTracker] Loading history after the setting came on failed:', error);
        }
    }

    /**
     * Handle character initialization — load persisted history and record initial snapshot.
     * @param {Object} data - Full init_character_data message
     */
    async _onCharacterInit(data) {
        // A character switch tears this down while the reads below are in flight; resuming afterwards would put the
        // departed character's guild, roster and history into a tracker that now belongs to somebody else
        const epoch = this._epoch;
        const snapshotID = data.guild?.id ?? Object.values(data.guildCharacterMap || {})[0]?.guildID ?? null;
        this.guildSnapshotID = snapshotID == null ? null : String(snapshotID);
        // The leaderboard series belongs to the account, not to a guild: a
        // player with no guild reads the same ranking and keeps the same history
        if (this._recordsHistory()) await this._loadLeaderboardHistory();
        if (epoch !== this._epoch) return;

        const guild = data.guild;
        // The schedule belongs to the guild this login names; no guild, or no stated offset, holds none
        setScheduleHourOffset(guild ? (guild.trialScheduleHourOffset ?? data.guildTrialScheduleHourOffset) : null);
        if (!guild) {
            // Not in a guild. A login for the same character (a reconnect) tears nothing down first, so a guild
            // held from before the socket dropped (left or removed while it was down) is let go here
            if (this.ownGuildName || this.ownGuildID != null || Object.keys(this.memberMeta).length) {
                this._onGuildLeft();
            }
            return;
        }

        const guildName = guild.name;
        const previousGuildName = this.ownGuildName;
        const previousGuildID = this.ownGuildID;
        this.ownGuildName = guildName;
        this._notifyOwnGuildChange(previousGuildName);
        this.ownGuildLevel = typeof guild.level === 'number' ? guild.level : null;
        this.guildCreatedAt = guild.createdAt;
        this.guildType = guild.guildType || null;
        this.currentWeekStartAt = guild.currentWeekStartAt || null;

        // Extract guild ID and member metadata
        const guildCharacterMap = data.guildCharacterMap || {};
        const sharableMap = data.guildSharableCharacterMap || {};
        this.rawSharableMap = sharableMap;

        const charIds = Object.keys(guildCharacterMap);
        if (charIds.length > 0) {
            this.ownGuildID = guildCharacterMap[charIds[0]].guildID;
        }

        // Build member metadata
        this.memberMeta = {};
        // The snapshot's own server time: initialize() replays a stored login payload, which is as old as it was taken
        const rosterAt = Date.parse(data.currentTimestamp ?? '');
        this.memberMetaAt = Number.isFinite(rosterAt) ? rosterAt : Date.now();
        for (const [charId, sharableData] of Object.entries(sharableMap)) {
            const guildChar = guildCharacterMap[charId];
            const inviterId = guildChar?.inviterCharacterID;
            this.memberMeta[charId] = {
                name: sharableData.name,
                gameMode: sharableData.gameMode,
                joinTime: guildChar?.joinTime || null,
                invitedBy: sharableMap[inviterId]?.name || null,
                inactiveTime: parseInactiveTime(sharableData.inactiveTime),
                actionType: sharableData.actionType || '',
                isOnline: sharableData.isOnline || false,
                hideOnlineStatus: sharableData.hideOnlineStatus || false,
                signedUpSkillingTrialHrid: guildChar?.signedUpSkillingTrialHrid || '',
                signedUpCombatTrialHrid: guildChar?.signedUpCombatTrialHrid || '',
                signupWeekStartAt: guildChar?.signupWeekStartAt || null,
                ...signupFieldsFromGuildChar(guildChar),
            };
        }
        this._notifyMetaChanged();

        // One idle check for the guild this very snapshot names. It is not part of the XP history, so it runs
        // whatever `guildXPTracker` says, and needs no panel open: this handler runs at login
        noteServerTime(data.currentTimestamp);
        // At the snapshot's own server time: initialize() replays a stored login payload, which then lands in the
        // bucket it was taken in rather than in the bucket of the replay
        const snapshotAt = Date.parse(data.currentTimestamp ?? '');
        void recordIdleCheck({
            guildId: snapshotID,
            guildCharacterMap,
            sharableMap,
            at: Number.isFinite(snapshotAt) ? snapshotAt : undefined,
        });

        // Metadata is all the trials features need; history is the setting's own business
        if (!this._recordsHistory()) {
            // Another guild's history must not be merged into this one when tracking comes back
            if (guildName !== previousGuildName) this.guildXPHistory = nameMap();
            if (this.ownGuildID !== previousGuildID) this.memberXPHistory = {};
            return;
        }

        // Load persisted histories
        const endLoad = performanceMonitor.startSpan('bg:guildXPTracker', 'load history');
        // A failed read keeps what this tab already holds for the same record;
        // a record this tab has never held starts empty, which the merge-on-save
        // below makes safe
        const guildProbe = await storage.tryGet(`guildXP_${guildName}`, STORE_NAME);
        if (epoch !== this._epoch) return;
        this.guildXPHistory = this._resolveLoad(
            guildProbe,
            guildName === previousGuildName ? this.guildXPHistory : {},
            `guildXP_${guildName}`
        );
        // Histories recorded before repeats were rejected end in two identical
        // readings, which reads as a rate of zero. Heal them on the way in.
        for (const [name, arr] of Object.entries(this.guildXPHistory)) {
            this.guildXPHistory[name] = dropFlatRepeats(arr);
        }
        // Before the leaderboard had a record of its own, every guild it listed
        // was saved inside the player's own guild record — one copy per guild
        // the account has played in. Move the others across; the record they
        // leave is rewritten only once the account-wide one has landed.
        const foreign = guildProbe === null ? [] : Object.keys(this.guildXPHistory).filter((n) => n !== guildName);
        if (foreign.length) {
            const moved = nameMap();
            for (const name of foreign) {
                moved[name] = this.guildXPHistory[name];
                delete this.guildXPHistory[name];
            }
            this.leaderboardXPHistory = mergeXPHistories(this.leaderboardXPHistory, moved);
        }
        let membersProbe = null;
        if (this.ownGuildID) {
            membersProbe = await storage.tryGet(`memberXP_${this.ownGuildID}`, STORE_NAME);
            if (epoch !== this._epoch) return;
            this.memberXPHistory = this._resolveLoad(
                membersProbe,
                this.ownGuildID === previousGuildID ? this.memberXPHistory : {},
                `memberXP_${this.ownGuildID}`
            );
            // Self-heal on the way in. The history map never forgets anybody it
            // has ever sampled, so a member who left the guild kept their weekly
            // rate, did nothing all day because they were gone, and sat in the
            // roster's "Gone quiet" list permanently — headed `#9349`, because
            // they had been dropped from the member list and there was no name
            // left to head it with. The login snapshot is the whole roster, so
            // it is the one moment this can be said with certainty.
            const departed = pruneDepartedMembers(this.memberXPHistory, Object.keys(guildCharacterMap));
            if (departed.length) {
                console.warn(
                    `[GuildXPTracker] Dropping ${departed.length} member${departed.length === 1 ? '' : 's'} ` +
                        `no longer in the guild: ${departed.slice(0, 8).join(', ')}` +
                        `${departed.length > 8 ? `, +${departed.length - 8} more` : ''}`
                );
                // As-is only after a read that was made: memory kept over a failed one can lack readings storage holds
                this._persist(`memberXP_${this.ownGuildID}`, this.memberXPHistory, {
                    overwrite: membersProbe !== null,
                });
            }
        }
        endLoad();

        this._pushLoginSample(data);

        // Persist — queued, not awaited. storage.set is debounced and its
        // promise resolves only when the 3-second timer fires, so awaiting two
        // of them in series is six seconds of waiting for timers whose entire
        // purpose is to not write yet. The trace read it as a six-second save;
        // the actual write is milliseconds, and flushAll on unload covers the
        // tab closing before the timer lands.
        //
        // Straight after a successful load, memory is storage plus the heal and
        // the prune above, both of which are meant to lose entries — so that one
        // save writes as-is; a load that failed goes through the merge instead.
        const endSave = performanceMonitor.startSpan('bg:guildXPTracker', 'queue save');
        if (foreign.length) {
            this._persistMigrated(guildName, this.guildXPHistory);
        } else {
            this._persist(`guildXP_${guildName}`, this.guildXPHistory, { overwrite: guildProbe !== null });
        }
        if (this.ownGuildID) {
            this._persist(`memberXP_${this.ownGuildID}`, this.memberXPHistory, { overwrite: membersProbe !== null });
        }
        endSave();
    }

    /**
     * Finish moving other guilds' series out of the own-guild record: the
     * account-wide record is written first, and the own-guild record is
     * rewritten without them only if that write landed.
     * @param {string} guildName - The own guild
     * @param {Object} ownMap - The own-guild map, already without the moved series
     * @returns {Promise<void>}
     */
    async _persistMigrated(guildName, ownMap) {
        const saved = await this._persist(LEADERBOARD_KEY, this.leaderboardXPHistory);
        // Not landed: the old record still holds the series, so it is saved by merge
        await this._persist(`guildXP_${guildName}`, ownMap, { overwrite: saved === true });
    }

    /**
     * Wait for the history load, where it matters.
     *
     * An update that lands mid-load would otherwise write into an empty history
     * and be overwritten the moment the real one arrives. The handlers await it
     * only while a load is pending: the display redraws synchronously on the
     * same message, and a reading recorded even a microtask later is drawn one
     * reading behind — a series of two shows as a blank rate.
     * @returns {Promise<void>}
     */
    async whenReady() {
        if (this.ready) await this.ready;
    }

    /**
     * Whether a frame came from a socket the game has since replaced.
     *
     * After a character switch a late frame from the old character's socket can still arrive, and every store here
     * is the new character's. Permissive only while the data manager has bound no socket (or its check is not
     * loaded yet, in the split build); once one is bound, a frame without a `{socket}` context is dropped. The
     * websocket hook always passes the context.
     * @param {Object} [context] - What the websocket hook passed with the frame (`{socket}`)
     * @returns {boolean} True when the frame must be ignored
     */
    _isStaleSocket(context) {
        return dataManager.isFromActiveSocket?.(context) === false;
    }

    /**
     * The character left its guild (`guild_updated` with `guild: null`). Everything that named the guild
     * and its roster goes, as a guildless login holds none of it; the departed guild's saved history stays
     * in storage for if they go back. The departed name and id are held only so the next guild is read as a
     * change from it, which loads that guild's record instead of carrying this one's.
     */
    _onGuildLeft() {
        this._epoch += 1;
        const previous = this.ownGuildName;
        if (previous) this.departedGuildName = previous;
        if (this.ownGuildID != null) this.departedGuildID = this.ownGuildID;
        this.ownGuildName = null;
        this.ownGuildID = null;
        this.guildSnapshotID = null;
        this.ownGuildLevel = null;
        this.guildCreatedAt = null;
        this.guildType = null;
        this.currentWeekStartAt = null;
        this.memberMeta = {};
        this.memberMetaAt = null;
        this.rawSharableMap = {};
        // The members' series too: with no roster held, the roster view falls back to every series in memory
        // and drew the guild just left. A new object, so a save already queued still writes the old map; going
        // back to the same guild folds the stored record under memory on its first save
        this.memberXPHistory = {};
        setScheduleHourOffset(null);
        this._notifyOwnGuildChange(previous);
        this._notifyMetaChanged();
    }

    /**
     * Handle guild_updated — record guild-level XP.
     * @param {Object} data - guild_updated message
     * @param {Object} [context] - The frame's socket
     */
    async _onGuildUpdated(data, context) {
        if (this._isStaleSocket(context)) return;
        const guild = data.guild;
        // `guild: null` is the game saying the character left its guild; a missing field says nothing
        if (guild === null) {
            this._onGuildLeft();
            return;
        }
        if (!guild) return;
        // A character switch (or the feature turning off) tears the tracker down while a history load this message is
        // waiting on is in flight; resuming afterwards would put the departed character's guild into the next one
        const epoch = this._epoch;

        // Mark the incoming identity before waiting for history, so readers can reject mixed guild/member data.
        const previousSnapshotID = this.guildSnapshotID;
        if (guild.id != null) this.guildSnapshotID = String(guild.id);

        // Guild identity may arrive before the member update. Keep the old ID until that update can load its
        // history, but stop exposing the departed guild's roster under the arriving guild's name.
        if (guild.id != null && this.ownGuildID != null && String(guild.id) !== String(this.ownGuildID)) {
            this.memberMeta = {};
            this.memberMetaAt = null;
            // The departed guild's schedule is not the arriving guild's. Once: `ownGuildID` stays the departed
            // guild's until the roster arrives, and a second message of the arriving guild may not state the offset
            if (String(guild.id) !== previousSnapshotID) setScheduleHourOffset(null);
        }
        if (this._loadsPending > 0) await this.whenReady();
        if (epoch !== this._epoch) return;

        // Kept when the message does not state it (0 is a stated value)
        const scheduleOffset = guild.trialScheduleHourOffset ?? data.guildTrialScheduleHourOffset;
        if (scheduleOffset !== undefined && scheduleOffset !== null) setScheduleHourOffset(scheduleOffset);

        const name = guild.name;
        // A guild left earlier counts as the one being changed from, so joining another reads that
        // guild's record rather than starting from what the left one held
        const previous = this.ownGuildName || this.departedGuildName;
        this.departedGuildName = null;
        const previousShown = this.ownGuildName;
        this.ownGuildName = name;
        this._notifyOwnGuildChange(previousShown);
        this.ownGuildLevel = typeof guild.level === 'number' ? guild.level : this.ownGuildLevel;
        this.guildCreatedAt = guild.createdAt;
        if (!this._recordsHistory()) {
            if (previous && previous !== name) this.guildXPHistory = nameMap();
            this.guildType = guild.guildType || this.guildType;
            this.currentWeekStartAt = guild.currentWeekStartAt || this.currentWeekStartAt;
            this._notifyMetaChanged();
            return;
        }

        // A guild change mid-session. The map in hand is the guild just left's
        // key, and `_persist` below would write the whole of it — every series
        // it holds — under `guildXP_<new guild>`. The arriving guild's own
        // record is read instead, as `_onCharacterInit` already does
        if (previous && previous !== name) {
            const loaded = await this._loadMap(`guildXP_${name}`, {});
            // Another change may have landed while the read was in flight
            if (epoch !== this._epoch || this.ownGuildName !== name) return;
            this.guildXPHistory = loaded;
        }
        this.guildType = guild.guildType || this.guildType;
        this.currentWeekStartAt = guild.currentWeekStartAt || this.currentWeekStartAt;
        this._notifyMetaChanged();

        if (!this.guildXPHistory[name]) {
            this.guildXPHistory[name] = [];
        }

        const t = Date.now();
        pushXP(this.guildXPHistory[name], { t, xp: guild.experience });
        this._persist(`guildXP_${name}`, this.guildXPHistory);
    }

    /**
     * Handle guild_characters_updated — record per-member XP.
     * @param {Object} data - guild_characters_updated message
     * @param {Object} [context] - The frame's socket
     */
    async _onMembersUpdated(data, context) {
        if (this._isStaleSocket(context)) return;
        // See `_onGuildUpdated`: a teardown during the awaits below must not be undone by this message
        const epoch = this._epoch;
        const guildCharacterMap = data.guildCharacterMap || {};
        const sharableMap = data.guildSharableCharacterMap || {};

        // Detect guild change (same character, different guild)
        const charIds = Object.keys(guildCharacterMap);
        const newGuildID = charIds.length > 0 ? guildCharacterMap[charIds[0]].guildID : null;

        // An initial history load may still be pending. Invalidate outgoing signups immediately on receipt.
        // The offset held may already be this guild's: its `guild_updated` can arrive first (`guildSnapshotID`)
        const clearDepartedSchedule = () => {
            if (String(newGuildID) !== this.guildSnapshotID) setScheduleHourOffset(null);
        };
        // A guild left earlier counts as the one being changed from
        const heldGuildID = this.ownGuildID ?? this.departedGuildID;
        if (newGuildID && heldGuildID && String(newGuildID) !== String(heldGuildID)) {
            this.memberMeta = {};
            this.memberMetaAt = null;
            clearDepartedSchedule();
        }
        if (this._loadsPending > 0) await this.whenReady();
        if (epoch !== this._epoch) return;
        this.rawSharableMap = sharableMap;

        if (newGuildID && heldGuildID && newGuildID !== heldGuildID) {
            // Readers must not pair the arriving guild ID with the departed guild's signups while history loads.
            this.memberMeta = {};
            this.memberMetaAt = null;
            clearDepartedSchedule();
            // Guild switched — drop the old guild's member data and load the new
            // guild's record. A read that fails here starts the new record empty
            // rather than carrying the old guild's members into it; nothing is
            // lost because every save merges what is stored under memory first.
            //
            // `ownGuildID` is stamped *before* the await, exactly as
            // `_onGuildUpdated` stamps `ownGuildName` before its own load: two
            // switches racing (a fast double guild-hop, or two updates arriving
            // close together) can otherwise resolve out of order and leave the
            // *first* switch's guild in memory last, with `ownGuildID` naming
            // one guild and `memberXPHistory` holding another's. Stamping first
            // lets the check below tell a superseded read apart from a fresh one.
            this.ownGuildID = newGuildID;
            if (this._recordsHistory()) {
                const loaded = await this._loadMap(`memberXP_${newGuildID}`, {});
                // Another switch may have landed while this read was in flight
                if (epoch !== this._epoch || this.ownGuildID !== newGuildID) return;
                this.memberXPHistory = loaded;
            } else {
                this.memberXPHistory = {};
            }
        } else if (newGuildID) {
            this.ownGuildID = newGuildID;
        }
        if (newGuildID) this.departedGuildID = null;

        // A refresh that carries most of the roster is the roster, and anybody
        // missing from it has left. A *delta* — one member's XP ticking over —
        // carries one entry out of a hundred, so the majority rule separates the
        // two cleanly and fails in the safe direction: an unrecognised shape
        // prunes nobody and the login snapshot heals it on the next load.
        //
        // Whether this message is ever a delta is genuinely unknown. It produced
        // no events in the one raw capture there is, so this is a judgement about
        // an unverified shape rather than a fact about it, and it is written to
        // be wrong harmlessly.
        const held = Object.keys(this.memberMeta).length;
        const carries = Object.keys(sharableMap).length;
        // A roster refresh (or the first roster after a switch cleared it) restates everyone's action; a delta does not
        if (carries > 0 && (!held || carries > held / 2)) {
            const rosterAt = Date.parse(data.currentTimestamp ?? '');
            this.memberMetaAt = Number.isFinite(rosterAt) ? rosterAt : Date.now();
        }
        if (held && carries > held / 2) {
            const gone = Object.keys(this.memberMeta).filter((charId) => !sharableMap[charId]);
            for (const charId of gone) delete this.memberMeta[charId];
            if (gone.length) {
                console.warn(`[GuildXPTracker] ${gone.length} member(s) are no longer on the guild roster`);
            }
        }

        // Update member metadata
        for (const [charId, sharableData] of Object.entries(sharableMap)) {
            const guildChar = guildCharacterMap[charId];
            const inviterId = guildChar?.inviterCharacterID;
            const before = this.memberMeta[charId];
            this.memberMeta[charId] = {
                name: sharableData.name,
                gameMode: sharableData.gameMode,
                joinTime: guildChar?.joinTime || null,
                invitedBy: sharableMap[inviterId]?.name || null,
                inactiveTime: parseInactiveTime(sharableData.inactiveTime),
                actionType: sharableData.actionType || '',
                isOnline: sharableData.isOnline || false,
                hideOnlineStatus: sharableData.hideOnlineStatus || false,
                signedUpSkillingTrialHrid: guildChar?.signedUpSkillingTrialHrid || '',
                signedUpCombatTrialHrid: guildChar?.signedUpCombatTrialHrid || '',
                signupWeekStartAt: guildChar?.signupWeekStartAt || null,
                ...signupFieldsFromGuildChar(guildChar),
            };
            this._stampLoadoutChanges(charId, before, this.memberMeta[charId], Boolean(guildChar));
        }
        this._notifyMetaChanged();

        // A check for the guild this message names (maps and guild id come from the same frame, so a character
        // switch during the awaits above cannot mix another guild's members in; `epoch` was re-checked above)
        // A delta (one member of a hundred) is not a roster check, by the same majority rule as the prune above.
        // With nothing held (right after a guild switch cleared the roster) there is nothing to compare against, and
        // a message cannot vouch for its own completeness, so it is skipped: a missed check, not a thin one.
        if (held && carries > held / 2) {
            void recordIdleCheck({ guildId: newGuildID, guildCharacterMap, sharableMap });
        }

        if (!this._recordsHistory()) return;

        const t = Date.now();

        for (const [charId, guildChar] of Object.entries(guildCharacterMap)) {
            if (!this.memberXPHistory[charId]) {
                this.memberXPHistory[charId] = [];
            }
            pushXP(this.memberXPHistory[charId], { t, xp: guildChar.guildExperience });
        }

        if (this.ownGuildID) {
            this._persist(`memberXP_${this.ownGuildID}`, this.memberXPHistory);
        }
    }

    /**
     * Handle guild_trial_signup_updated — update a single member's trial signup state.
     * @param {Object} data - guild_trial_signup_updated message
     * @param {Object} [context] - The frame's socket
     */
    _onTrialSignupUpdated(data, context) {
        if (this._isStaleSocket(context)) return;
        const charId = String(data.characterId);
        const meta = this.memberMeta[charId];
        if (!meta) return;
        // Role and loadout ids only when the message states them (see signupFieldsFromUpdate); a trial that
        // changed takes its role and loadout with it, so they are worked out against the trials held before
        const before = { ...meta };
        const fields = signupFieldsFromUpdate(meta, data);
        meta.signedUpSkillingTrialHrid = data.signedUpSkillingTrialHrid || '';
        meta.signedUpCombatTrialHrid = data.signedUpCombatTrialHrid || '';
        meta.signupWeekStartAt = data.signupWeekStartAt || null;
        Object.assign(meta, fields);
        this._stampLoadoutChanges(charId, before, meta, true);
        this._notifyMetaChanged();
    }

    /**
     * Remember when a member's signed-up loadout id changed, so a loadout view taken earlier can be called out
     * of date (the game's loadout reply names no id). First sight of a member is not a change. Skipped when the
     * message did not carry the member at all, since their fields then read as empty.
     * @param {string} charId
     * @param {Object|undefined} before - Held meta, if any
     * @param {Object} after - The meta just written (its stamps are filled in here)
     * @param {boolean} carried - Whether the message actually carried this member
     * @param {number} [now]
     */
    _stampLoadoutChanges(charId, before, after, carried, now = Date.now()) {
        const stamps = { ...(before?.loadoutChangedAt || {}) };
        if (carried) {
            const changed = loadoutIdChanges(before, after);
            if (changed.combat) stamps.combat = now;
            if (changed.skilling) stamps.skilling = now;
        } else if (before) {
            // Not carried: keep what was held rather than reading missing fields as ids of 0
            for (const key of ['signedUpCombatLoadoutID', 'signedUpSkillingLoadoutID']) after[key] = before[key] ?? 0;
        }
        after.loadoutChangedAt = stamps;
    }

    /**
     * When a member's signed-up loadout id for a kind was last seen to change.
     * @param {string|number} characterID
     * @param {'combat'|'skilling'} kind
     * @returns {number|null} Epoch ms, or null if never seen to change
     */
    getLoadoutChangedAt(characterID, kind) {
        const at = this.memberMeta[characterID]?.loadoutChangedAt?.[kind];
        return Number.isFinite(at) ? at : null;
    }

    /**
     * Handle leaderboard_updated (category: guild) — record XP for all guilds on the guild leaderboard.
     * @param {Object} data - leaderboard_updated message
     * @param {Object} [context] - The frame's socket
     */
    async _onLeaderboardUpdated(data, context) {
        if (this._isStaleSocket(context)) return;
        if (data.leaderboardCategory !== 'guild') return;
        // The game drops a board older than the revision it already holds for the same view; an older frame
        // arriving late would otherwise be sampled as the newest reading. Judged on receipt, before the history
        // load is waited on, so arrival order is the order the revisions are compared in.
        if (this.revisionGate.isStale(data)) return;
        const epoch = this._epoch;
        if (this._loadsPending > 0) await this.whenReady();
        if (epoch !== this._epoch || !this._recordsHistory()) return;

        const rows = data.leaderboard?.rows;
        if (!rows || rows.length === 0) return;

        const t = Date.now();

        for (const row of rows) {
            const name = row.name;
            const xp = row.value2;
            if (!name || xp === undefined) continue;

            if (!this.leaderboardXPHistory[name]) {
                this.leaderboardXPHistory[name] = [];
            }
            pushXP(this.leaderboardXPHistory[name], { t, xp });
        }

        this._persist(LEADERBOARD_KEY, this.leaderboardXPHistory);
    }

    // ─── Public API (for display module) ─────────────────────────────────────

    /**
     * What the tracker actually holds, for telling "no samples yet" apart from
     * "the samples never arrived". A rate needs two readings: the leaderboard
     * refreshes every 20 minutes and only while the panel is open, so a column
     * can be legitimately blank for a long time on a fresh install.
     *
     * Console: Toolasha.Debug.guildXp()
     * @returns {Object} Sample counts and spans per guild
     */
    debugState() {
        const summary = (history) =>
            Object.entries(history)
                .map(([name, arr]) => ({
                    name,
                    samples: arr.length,
                    spanHours: arr.length > 1 ? +((arr[arr.length - 1].t - arr[0].t) / 3600000).toFixed(2) : 0,
                    newest: arr.length ? new Date(arr[arr.length - 1].t).toISOString() : null,
                }))
                .sort((a, b) => b.samples - a.samples);

        const guilds = summary(this._combinedHistories());
        const members = summary(this.memberXPHistory || {});
        console.log(`[Toolasha] Guild XP history — ${guilds.length} guilds, ${members.length} members tracked`);
        console.log('Guilds with at least 2 samples can show a rate:');
        console.table(guilds.slice(0, 25));
        return { ownGuildName: this.ownGuildName, ownGuildID: this.ownGuildID, guilds, members };
    }

    /**
     * Get XP/hr stats for a guild.
     * @param {string} guildName
     * @returns {{lastXPH: number, lastHourXPH: number, lastDayXPH: number, chart: Array}}
     */
    getGuildStats(guildName) {
        // Another guild is read off the board alone, which moves every 20 minutes: two readings that differ are at
        // least that far apart, however close together the board was opened
        const boardOnly = !this.guildXPHistory[guildName]?.length;
        return calcStats(this._seriesOf(guildName), boardOnly ? LEADERBOARD_REFRESH_MS : 0);
    }

    /**
     * Get XP/hr stats for a guild member.
     * @param {string} characterID
     * @returns {{lastXPH: number, lastHourXPH: number, lastDayXPH: number, chart: Array}}
     */
    getMemberStats(characterID) {
        return calcStats(this.memberXPHistory[characterID]);
    }

    /**
     * Get metadata for a guild member.
     * @param {string} characterID
     * @returns {{name: string, gameMode: string, joinTime: string, invitedBy: string}|null}
     */
    getMemberMeta(characterID) {
        return this.memberMeta[characterID] || null;
    }

    /**
     * Subscribe to the own guild name becoming known or changing. A panel restored on page load draws before the
     * guild arrives, and nothing else tells it to draw again.
     * @param {function(string|null): void} callback - Called with the new name
     * @returns {function(): void} Unsubscribe
     */
    onOwnGuildChange(callback) {
        this.ownGuildListeners.add(callback);
        return () => this.ownGuildListeners.delete(callback);
    }

    /**
     * Subscribe to the roster, sign-ups or current week having been written. Fires after the
     * write, including writes that waited on a storage read, so a subscriber reads the new state.
     * @param {function(): void} callback - Called with no arguments
     * @returns {function(): void} Unsubscribe
     */
    onMetaChanged(callback) {
        this.metaListeners.add(callback);
        return () => this.metaListeners.delete(callback);
    }

    /** Tell subscribers the roster, sign-ups or week were written */
    _notifyMetaChanged() {
        for (const callback of [...this.metaListeners]) {
            try {
                callback();
            } catch (error) {
                console.error('[GuildXPTracker] Roster listener failed:', error);
            }
        }
    }

    /**
     * Tell subscribers the guild name changed, if it did.
     * @param {string|null} previous - The name before this update
     */
    _notifyOwnGuildChange(previous) {
        if (previous === this.ownGuildName) return;
        for (const callback of [...this.ownGuildListeners]) {
            try {
                callback(this.ownGuildName);
            } catch (error) {
                console.error('[GuildXPTracker] Own-guild listener failed:', error);
            }
        }
    }

    /**
     * Get own guild name.
     * @returns {string|null}
     */
    getOwnGuildName() {
        return this.ownGuildName;
    }

    /**
     * Get own guild ID.
     * @returns {string|null}
     */
    getOwnGuildID() {
        return this.ownGuildID;
    }

    /** Guild identity from the latest guild object, for checking that its member roster has caught up. */
    getOwnGuildSnapshotID() {
        return this.guildSnapshotID;
    }

    /**
     * Get guild creation date.
     * @returns {string|null}
     */
    getGuildCreatedAt() {
        return this.guildCreatedAt;
    }

    /**
     * Get the current guild trial week start timestamp.
     * @returns {string|null}
     */
    getCurrentWeekStartAt() {
        return this.currentWeekStartAt;
    }

    /**
     * Get the guild type ('standard', 'ironcow', etc.)
     * @returns {string|null}
     */
    getGuildType() {
        return this.guildType;
    }

    /**
     * Get member list with IDs.
     * @returns {Array<{characterID: string, name: string, gameMode: string, joinTime: string, invitedBy: string}>}
     */
    getMemberList() {
        return Object.entries(this.memberMeta).map(([charId, meta]) => ({
            characterID: charId,
            ...meta,
        }));
    }

    /**
     * When the game last sent the roster {@link getMemberList} reads, so a reader can say how old members'
     * actions are. Guildmates' actions are not pushed as they change.
     * @returns {number|null} Epoch ms, or null when no roster is held
     */
    getMemberListAt() {
        return Object.keys(this.memberMeta).length ? this.memberMetaAt : null;
    }

    /**
     * Get the raw sharable-data entry for a guild member, for inspecting the
     * fields the game actually sends (console: Toolasha.guild.memberSample()).
     * @param {string} [name] - Member name; first member when omitted
     * @returns {Object|null}
     */
    getRawMemberSample(name) {
        const map = this.rawSharableMap || {};
        const entries = Object.values(map);
        if (!entries.length) return null;
        if (!name) return entries[0];
        return entries.find((e) => e?.name === name) || null;
    }

    /**
     * Get all guild XP histories (for guild leaderboard display).
     * @returns {Object} guildName → [{t, xp}]
     */
    getAllGuildHistories() {
        return this._combinedHistories();
    }

    /**
     * Get current guild XP (latest recorded value).
     * @param {string} guildName
     * @returns {number|null}
     */
    getCurrentGuildXP(guildName) {
        const history = this._seriesOf(guildName);
        if (history.length === 0) return null;
        return history[history.length - 1].xp;
    }

    /**
     * Get latest member XP.
     * @param {string} characterID
     * @returns {number|null}
     */
    getMemberXP(characterID) {
        const history = this.memberXPHistory[characterID];
        if (!history || history.length === 0) return null;
        return history[history.length - 1].xp;
    }

    /**
     * Calculate time to next guild level.
     * @param {string} guildName
     * @returns {number|null} Milliseconds, or null
     */
    getTimeToLevel(guildName) {
        const series = this._seriesOf(guildName);
        if (!series.length) return null;
        const newest = series[series.length - 1];

        // The last day when it spans long enough to project from, else back to the nearest reading that does:
        // two readings seconds apart turn one grant into an hourly rate
        const longEnough = (sample) => newest.t - sample.t >= MIN_ETA_SPAN_MS;
        const day = inLastInterval(series, WINDOW_1D);
        const from = day.length && longEnough(day[0]) ? day[0] : series.findLast(longEnough);
        if (!from) return null;

        return calcTimeToLevel(newest.xp, calcXPH(from, newest));
    }

    /**
     * Get ETA info for the next level-earned (+1) guild member slot.
     * Only available for the player's own guild, since level is only tracked for that guild.
     * The level comes from the guild message when it carried one, otherwise it is read off
     * the XP curve; the XP table is the native one when initClientData is at hand.
     * @param {string} guildName
     * @returns {null|{targetLevel: number, xpRemaining: number, status: 'ok'|'zero-rate'|'collecting-data', etaMs?: number, rateBasis?: '24h'|'1h', rateValue?: number}}
     */
    getNextMemberSlotETA(guildName) {
        if (!guildName || guildName !== this.ownGuildName) return null;

        const currentXP = this.getCurrentGuildXP(guildName);
        if (currentXP === null) return null;

        const guildLevel = this.ownGuildLevel ?? guildLevelFromXP(currentXP).level;
        const levelExperienceTable =
            dataManager.getInitClientData?.()?.levelExperienceTable ?? LEVEL_EXPERIENCE_TABLE_BY_LEVEL;

        return calcNextMemberSlotETA(guildLevel, currentXP, this._seriesOf(guildName), levelExperienceTable);
    }

    /**
     * A member's recorded XP samples.
     *
     * Handed out as a copy: these arrays are appended to by the websocket
     * handlers, and a reader that holds the live array sees it change under it
     * mid-render.
     *
     * @param {string} characterID
     * @returns {Array<{t: number, xp: number}>} Oldest first; empty when untracked
     */
    getMemberSeries(characterID) {
        return [...(this.memberXPHistory[characterID] || [])];
    }

    /**
     * Every tracked member's XP samples, for anything that has to compare them
     * against each other — a share of the guild's XP is only meaningful beside
     * everybody else's.
     * @returns {Object<string, Array<{t: number, xp: number}>>} characterID → samples
     */
    getAllMemberSeries() {
        const out = {};
        for (const [charId, series] of Object.entries(this.memberXPHistory)) {
            out[charId] = [...series];
        }
        return out;
    }

    /**
     * A guild's recorded XP samples.
     * @param {string} guildName
     * @returns {Array<{t: number, xp: number}>} Oldest first; empty when untracked
     */
    getGuildSeries(guildName) {
        return this._seriesOf(guildName);
    }

    /**
     * Where a guild sits on the level curve, from its latest recorded XP.
     * @param {string} guildName
     * @returns {{level: number, currentXP: number, nextLevelXP: number|null, xpToNext: number|null}|null}
     */
    getGuildLevelProgress(guildName) {
        const currentXP = this.getCurrentGuildXP(guildName);
        if (currentXP === null) return null;
        return guildLevelFromXP(currentXP);
    }

    /**
     * Reset member XP history for the current guild.
     * Used to clear corrupted data (e.g., after a guild switch).
     */
    async resetMemberData() {
        if (!this.ownGuildID) return;
        this.memberXPHistory = {};
        // The one member write that is meant to lose entries
        await this._persist(`memberXP_${this.ownGuildID}`, this.memberXPHistory, { overwrite: true });
    }

    /**
     * Cleanup when disabled.
     */
    disable() {
        this._epoch += 1;
        for (const unregister of this.unregisterHandlers) {
            unregister();
        }
        this.unregisterHandlers = [];

        this.ownGuildName = null;
        this.ownGuildID = null;
        this.departedGuildName = null;
        this.departedGuildID = null;
        this.guildSnapshotID = null;
        this.ownGuildLevel = null;
        this.guildCreatedAt = null;
        this.guildXPHistory = nameMap();
        this.leaderboardXPHistory = nameMap();
        this.memberXPHistory = {};
        this.memberMeta = {};
        this.memberMetaAt = null;
        // The next character's boards start their revisions afresh
        this.revisionGate.reset();
        setScheduleHourOffset(null);
        resetIdleWeekState();
        this.initialized = false;
    }
}

const guildXPTracker = new GuildXPTracker();

onSyncPullApplied((written) => {
    if (guildXPTracker.initialized) return guildXPTracker._adoptPulled(written);
    return undefined;
});

export default {
    name: 'Guild XP Tracker',
    initialize: () => guildXPTracker.initialize(),
    cleanup: () => {
        try {
            return guildXPTracker.disable();
        } catch (error) {
            console.error('[Guild XP Tracker] Disable failed part-way:', error);
        } finally {
            guildXPTracker.initialized = false;
        }
    },
    resetMemberData: () => guildXPTracker.resetMemberData(),
    getRawMemberSample: (name) => guildXPTracker.getRawMemberSample(name),
    debugState: () => guildXPTracker.debugState(),
};

export { guildXPTracker, calcTimeToLevel };
