/**
 * The split layout's packer: cut a payload into parts at record boundaries,
 * name each by the hash of its text, pack each on its own, and put them back
 * together on the way down. See `sync-layout.js` for the layout itself.
 *
 * Parts are verbatim spans of the payload text, in order, so joining them gives
 * back exactly the text that was hashed: the manifest's `hash` and `bytes`, the
 * fingerprint a pull compares, and every baseline built from the text mean what
 * they meant in the chunk layout.
 *
 * Where a store is cut is decided by its record keys, never by position: a key
 * whose hash has its low bits clear starts a new part, with the number of bits
 * (the store's divisor) chosen from the store's size. A changed record then
 * changes only the part it sits in, and an added or removed key only the part
 * it lands in. A record bigger than {@link BIG_RECORD_CHARS} sits alone, so the
 * few large records that change every push (an XP history) do not drag their
 * neighbours up with them. The divisor is read back from the gist's manifest and
 * kept until the store has grown or shrunk past twice the target, so two devices
 * agree on the cut and it does not flap.
 *
 * A record rewritten on most pushes (see {@link hotRecordFlags}) is also cut away from the records beside it
 * that are not, so a push re-uploads the hot records and not the cold neighbors a key hash put them with. Those
 * cuts are added after the scale and divisors are settled, from a budget of their own ({@link HOT_CUT_BUDGET}),
 * so they never move either: a build without them cuts every cold part the same way.
 */

import { GistError } from './gist-client.js';
import { compressionAvailable, gzipText, gunzipToText } from './sync-compress.js';
import {
    KDF_ITERATIONS,
    base64ToBytes,
    bytesToBase64,
    deriveSplitKeys,
    openPart,
    partDigest,
    sealPart,
} from './sync-crypto.js';
import { MAX_GIST_FILES, SPLIT_LAYOUT, isSplitManifest, partFileName } from './sync-layout.js';

/** Plaintext characters a part aims for at scale 0 */
export const BASE_TARGET_CHARS = 256 * 1024;

/** A record bigger than this is a part of its own */
export const BIG_RECORD_CHARS = 128 * 1024;

/**
 * Parts the cold cut (scale, divisors, big records) aims to stay under; the scale is chosen against this alone.
 * The hot-record cuts add up to {@link HOT_CUT_BUDGET} more, and that sum is what has to fit: a write keeps the
 * previous write's parts for one generation (see `writeSyncGist`), so twice it, plus the manifest and the marker,
 * must stay within `MAX_GIST_FILES`.
 */
export const MAX_PARTS = 90;

/**
 * Records rewritten on most pushes, by store: every key starting with one of the prefixes. Each is checked
 * against its writer:
 * - `xpHistory_<id>`: the skill XP series (skills/xp-tracker.js), saved after every completed action. The
 *   store's daily checkpoint records (`skillCheckpointRec_`, `abilityCheckpointRec_`) take one reading a day
 *   and stay cold.
 * - `queueSnapshot_<id>`: the action queue (queue-monitor/queue-snapshot.js), rewritten whenever the queue
 *   changes and at least hourly while the character is played.
 * - `<kind>SessionsRec_<id>_<day>`: the three alchemy trackers' sessions (alchemy/alchemy-session-store.js),
 *   written immediately on every completed alchemy action. Filed by the day a session started, so the one being
 *   written is not always the newest day: the whole family is hot.
 */
const HOT_KEY_PREFIXES = {
    xpHistory: ['xpHistory'],
    queueSnapshots: ['queueSnapshot_'],
    alchemyHistory: ['coinifySessionsRec_', 'decomposeSessionsRec_', 'transmuteSessionsRec_'],
};

/**
 * Per-day recorders whose newest record per character is rewritten on most pushes, by store. Their keys are
 * `<prefix>_<charId>_<YYYY-MM-DD>` (`YYYY-MM` for a monthly one), the shape day-row-retention.js parses, and
 * every record but the newest is a settled day:
 * - `combatLootRec`: combat loot (networth/combat-loot-recorder.js), on every `new_battle`.
 * - `itemFlowRec`: item flow (networth/item-flow-recorder.js), on every inventory change.
 * - `prodIncomeRec`: production income (networth/production-income-recorder.js), monthly records, on every
 *   completed production action.
 */
const HOT_DATED_PREFIXES = {
    networthHistory: ['combatLootRec', 'itemFlowRec', 'prodIncomeRec'],
};

/**
 * Dated families whose newest record per character is hot, but never the whole family: each month of the series
 * is a large record, so the whole-family fallback (see {@link chooseHotFlags}) would re-upload every month on
 * every push. Their records are cut hot in a finer cut, or not at all.
 * - `networthSeries`: the net-worth series (networth/networth-history.js), monthly records, a point an hour.
 */
const NEWEST_ONLY_DATED_PREFIXES = {
    networthHistory: ['networthSeries'],
};

/**
 * Every dated family of a store, for the write counter ({@link isHotWriteKey}).
 * @param {string} storeName - The store
 * @returns {Array<string>} Its family prefixes
 */
function datedFamilies(storeName) {
    return [
        ...(Object.hasOwn(HOT_DATED_PREFIXES, storeName) ? HOT_DATED_PREFIXES[storeName] : []),
        ...(Object.hasOwn(NEWEST_ONLY_DATED_PREFIXES, storeName) ? NEWEST_ONLY_DATED_PREFIXES[storeName] : []),
    ];
}

/** A dated recorder key: prefix, character id, chunk date (the day-row-retention.js pattern) */
const DATED_KEY = /^([A-Za-z]+)_([0-9a-zA-Z]+)_(\d{4}-\d{2}(?:-\d{2})?)$/;

/**
 * Which of a store's records are hot: rewritten on most pushes, so they are cut away from the cold records
 * beside them. Decided by the key names alone (and, for a dated family, by which of its dates are present),
 * never by the clock or the device, so every device cuts the same payload text the same way.
 * @param {string} storeName - The store
 * @param {Array<string|null>} keys - Its record keys, in payload order (null for one that could not be read)
 * @param {Object} [options] - Options
 * @param {boolean} [options.newestOnly] - For a dated family, only each character's newest record is hot (the
 *   finer cut); false makes the whole family hot (one run per family, far fewer cuts)
 * @param {boolean} [options.newestOnlyFamilies] - Also make each character's newest record hot in the families
 *   that are never hot whole ({@link NEWEST_ONLY_DATED_PREFIXES}), whatever `newestOnly` says; false leaves
 *   those families cold
 * @returns {Array<boolean>|null} One flag per key, or null when the store has no hot records
 */
export function hotRecordFlags(storeName, keys, { newestOnly = true, newestOnlyFamilies = true } = {}) {
    const prefixes = Object.hasOwn(HOT_KEY_PREFIXES, storeName) ? HOT_KEY_PREFIXES[storeName] : null;
    const dated = Object.hasOwn(HOT_DATED_PREFIXES, storeName) ? HOT_DATED_PREFIXES[storeName] : [];
    const newestAlways = Object.hasOwn(NEWEST_ONLY_DATED_PREFIXES, storeName)
        ? NEWEST_ONLY_DATED_PREFIXES[storeName]
        : [];
    if (!prefixes && dated.length === 0 && newestAlways.length === 0) return null;
    const groups = new Array(keys.length).fill(null);
    const newest = new Map();
    keys.forEach((key, index) => {
        const match = typeof key === 'string' ? DATED_KEY.exec(key) : null;
        if (!match) return;
        const whole = dated.includes(match[1]);
        if (!whole && !(newestOnlyFamilies && newestAlways.includes(match[1]))) return;
        const group = `${match[1]}_${match[2]}`;
        groups[index] = { group, date: match[3], whole };
        const held = newest.get(group);
        if (held === undefined || match[3] > held) newest.set(group, match[3]);
    });
    return keys.map(
        (key, index) =>
            (typeof key === 'string' && Boolean(prefixes?.some((prefix) => key.startsWith(prefix)))) ||
            (groups[index] !== null &&
                ((!newestOnly && groups[index].whole) || newest.get(groups[index].group) === groups[index].date))
    );
}

/**
 * How far back a dated record's date may lie and still be the one being written, for {@link isHotWriteKey}.
 * The recorders file a row under the UTC date of its local day's start, so a player east of Greenwich writes
 * today's row under yesterday's UTC date; two days covers every time zone.
 */
const HOT_WRITE_DATE_SLACK_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Undated records the write counter ({@link isHotWriteKey}) counts as hot and the hot cut leaves cold, by store
 * (see {@link HOT_WRITE_ONLY_FAMILIES} for why the two differ). Whole keys, matched exactly.
 * - `characterActivityStatus` `character_<id>`: what character select shows for a character
 *   (character-activity/character-activity-collector.js), rewritten with a fresh `observedAt` on every
 *   `actions_updated` and `character_info_updated`, the same kind of record as the queue snapshot.
 * - `characterActivityStatus` `accountPreferences`: three settings mirrored for character select, rewritten
 *   beside it on every one of those messages. Its value changes when one of those settings does (that settings
 *   write is cold, so the push goes up at once then), and also on a character switch with no settings write:
 *   `mirrorAccountPreferences` (character-activity-collector.js) copies the arriving character's own values,
 *   which may differ. That change is held like the rest, within the hour.
 */
const HOT_WRITE_ONLY_KEYS = {
    characterActivityStatus: [/^character_[0-9a-zA-Z]+$/, /^accountPreferences$/],
};

/** A loot log hour record, `lootLogRec_<charId>_<YYYY-MM-DDTHH>` (UTC hour); its floor and deletions keys differ */
const LOOT_LOG_HOUR_KEY = /^lootLogRec_[0-9a-zA-Z]+_(\d{4}-\d{2}-\d{2}T\d{2})$/;

/** A net worth detail snapshot, `networthDetail_<charId>_<ms>`; the pre-split `networthDetail_<charId>` is not */
const NETWORTH_DETAIL_KEY = /^networthDetail_[0-9a-zA-Z]+_(\d+)$/;

/**
 * Records the write counter ({@link isHotWriteKey}) counts as hot while they are recent, but the hot cut
 * ({@link hotRecordFlags}) leaves cold: the cut decides how a split gist is laid out and must stay the same on
 * every device and build, while the counter only decides whether the interval push to a chunk gist may wait
 * (sync-manager `_mayHoldHotOnly`). A held record still goes up at the hourly push, a handoff, a pressed Push or
 * the next page's first push. `recordTime` gives the time a key names (ms), NaN for a malformed one of the
 * family, or null for a key outside it.
 * - `lootLogRec_<id>_<hour>`: the loot log (actions/loot-log-history.js), rewritten every few seconds while an
 *   action runs. The running entry is filed under the hour its run started, which stays put for the whole run,
 *   so the record being written can be many hours old: an hour up to {@link HOT_WRITE_DATE_SLACK_MS} old is hot.
 *   A run older than that sends the push on every tick, as before.
 * - `networthDetail_<id>_<t>`: the hourly item-level net worth snapshot (networth/networth-history.js
 *   `takeSnapshot`), written once and never edited. Each one also deletes the snapshot about 25 hours older,
 *   which the same window keeps hot.
 */
const HOT_WRITE_ONLY_FAMILIES = {
    lootLogHistory: [
        {
            recordTime: (key) => {
                const match = LOOT_LOG_HOUR_KEY.exec(key);
                return match ? Date.parse(`${match[1]}:00:00.000Z`) : null;
            },
        },
    ],
    networthHistory: [
        {
            recordTime: (key) => {
                const match = NETWORTH_DETAIL_KEY.exec(key);
                return match ? Number(match[1]) : null;
            },
        },
    ],
};

/*
 * Hot is decided by key, not by who wrote: some hot records also carry a player's own action. An xpHistory
 * series is hot at any date, the alchemy `*SessionsRec_` families are hot whole (a cleared or imported session
 * included), and a row dated ahead by a skewed clock is hot. Such a change is held like a tick's, never dropped:
 * the interval sends it within the hour since the last landed push (`HOT_ONLY_PUSH_EVERY_MS`), and a pressed
 * Push, the takeover push or the hidden tab's push sends it at once.
 */

/**
 * Whether one written key is a record the hot cut treats as hot ({@link hotRecordFlags}), judged from the key
 * alone, for the write counter (sync-dirty.js): a single write cannot see which date is a family's newest, so a
 * dated record counts as hot when its date is no more than {@link HOT_WRITE_DATE_SLACK_MS} old by this device's
 * clock. The recent records of {@link HOT_WRITE_ONLY_FAMILIES} count too. Anything else, a malformed key
 * included, is cold.
 * @param {string} storeName - The store written
 * @param {string} key - The key written
 * @param {number} [now] - The time to judge a date at
 * @returns {boolean} True for a hot record
 */
export function isHotWriteKey(storeName, key, now = Date.now()) {
    if (typeof key !== 'string') return false;
    if (Object.hasOwn(HOT_KEY_PREFIXES, storeName) && HOT_KEY_PREFIXES[storeName].some((p) => key.startsWith(p))) {
        return true;
    }
    if (Object.hasOwn(HOT_WRITE_ONLY_KEYS, storeName) && HOT_WRITE_ONLY_KEYS[storeName].some((re) => re.test(key))) {
        return true;
    }
    if (!Number.isFinite(now)) return false;
    const writeOnly = Object.hasOwn(HOT_WRITE_ONLY_FAMILIES, storeName) ? HOT_WRITE_ONLY_FAMILIES[storeName] : null;
    const written = writeOnly?.map((family) => family.recordTime(key)).find((t) => t !== null);
    if (written !== undefined) return Number.isFinite(written) && written >= now - HOT_WRITE_DATE_SLACK_MS;
    const families = datedFamilies(storeName);
    if (families.length === 0) return false;
    const match = DATED_KEY.exec(key);
    if (!match || !families.includes(match[1])) return false;
    const floor = new Date(now - HOT_WRITE_DATE_SLACK_MS).toISOString().slice(0, match[3].length);
    return match[3] >= floor;
}

/** The order stores get the hot budget in, and the stores with hot records */
const HOT_STORE_ORDER = ['xpHistory', 'queueSnapshots', 'alchemyHistory', 'networthHistory'];

/**
 * Gist files the hot budget leaves room for beyond the manifest and one marker: a second server marker, or files
 * someone else put in the gist. Both count toward `MAX_GIST_FILES` in `writeSyncGist`, and when two generations
 * of parts do not fit beside them the write drops the whole kept generation. Without this reserve, a full rewrite
 * at the most parts a write can need would land exactly on the ceiling, and one such file would cost the kept
 * generation.
 */
export const GIST_FILE_RESERVE = 6;

/**
 * Cuts between a hot and a cold record that one write may add on top of the cold cut. Each adds at most one
 * part. A write keeps the previous write's parts for one generation (see `writeSyncGist`), and the manifest, the
 * marker and {@link GIST_FILE_RESERVE} are files too, so two generations at the most parts a write can need
 * still fit in `MAX_GIST_FILES`: 2 * (MAX_PARTS + HOT_CUT_BUDGET) + 2 + GIST_FILE_RESERVE <= MAX_GIST_FILES.
 */
export const HOT_CUT_BUDGET = Math.floor((MAX_GIST_FILES - 2 - GIST_FILE_RESERVE) / 2) - MAX_PARTS;

/**
 * How many hot/cold boundaries a store's flags make.
 * @param {Array<boolean>} flags - From {@link hotRecordFlags}
 * @returns {number} Boundaries
 */
function edgeCount(flags) {
    let edges = 0;
    for (let index = 1; index < flags.length; index += 1) if (flags[index] !== flags[index - 1]) edges += 1;
    return edges;
}

/**
 * The hot flags a write cuts by, within a budget of hot/cold boundaries. Stores take the budget in a fixed order
 * ({@link HOT_STORE_ORDER}); a store whose finer cut (each character's newest day) does not fit what is left
 * tries its whole-family cut, and gets none when that does not fit either. A family that is never hot whole
 * ({@link NEWEST_ONLY_DATED_PREFIXES}) is tried in each, then dropped from it, so adding one never leaves a store
 * a coarser cut than it had without it. Decided from the key text alone, so every device holding the same
 * payload picks the same cuts.
 * @param {Object|null} scan - From {@link scanPayload}
 * @param {number} [budget] - Boundaries allowed
 * @returns {Map<string, Array<boolean>>} Flags by store name, for the stores that got a share
 */
export function chooseHotFlags(scan, budget = HOT_CUT_BUDGET) {
    const chosen = new Map();
    if (!scan) return chosen;
    let left = budget;
    const ladder = [
        { newestOnly: true, newestOnlyFamilies: true },
        { newestOnly: true, newestOnlyFamilies: false },
        { newestOnly: false, newestOnlyFamilies: true },
        { newestOnly: false, newestOnlyFamilies: false },
    ];
    for (const name of HOT_STORE_ORDER) {
        const store = scan.stores.find((candidate) => candidate.name === name);
        if (!store || !Array.isArray(store.keys) || store.keys.length < 2) continue;
        for (const step of ladder) {
            const flags = hotRecordFlags(name, store.keys, step);
            const edges = flags ? edgeCount(flags) : 0;
            if (edges === 0 || edges > left) continue;
            chosen.set(name, flags);
            left -= edges;
            break;
        }
    }
    return chosen;
}

/** Highest scale: target = BASE_TARGET_CHARS * 2^scale */
const MAX_SCALE = 12;

/** What a part's hash covers besides its text: the format, and the encoding, so a change of either renames it */
const hashLabel = (encoding) => `toolasha-part/1/${encoding}\n`;

/** How long the scan runs before ending the task */
const SLICE_MS = 10;

/**
 * Settle on the next task, hidden tab or not (a timer in a hidden tab waits a second or more).
 * @returns {Promise<void>} Settles on the next task
 */
function nextTask() {
    if (typeof MessageChannel !== 'function') return new Promise((resolve) => setTimeout(resolve, 0));
    return new Promise((resolve) => {
        let done = false;
        const channel = new MessageChannel();
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            channel.port1.onmessage = null;
            channel.port1.close();
            channel.port2.close();
            resolve();
        };
        const timer = setTimeout(finish, 0);
        channel.port1.onmessage = finish;
        channel.port2.postMessage(null);
    });
}

/**
 * A clock for a long loop.
 * @returns {() => Promise<void>|null} Call once per unit; await what it returns when it returns a promise
 */
function createSlicer() {
    let start = performance.now();
    return () => {
        if (performance.now() - start < SLICE_MS) return null;
        return nextTask().then(() => {
            start = performance.now();
        });
    };
}

/** The first index at or after `index` that is not JSON whitespace */
function skipSpace(text, index) {
    let at = index;
    while (at < text.length) {
        const code = text.charCodeAt(at);
        if (code !== 32 && code !== 10 && code !== 13 && code !== 9) return at;
        at += 1;
    }
    return at;
}

/** The index just past the JSON string starting at `start`, or -1 */
function skipString(text, start) {
    let index = start + 1;
    for (;;) {
        const quote = text.indexOf('"', index);
        if (quote < 0) return -1;
        let backslashes = 0;
        while (text.charCodeAt(quote - 1 - backslashes) === 92) backslashes += 1;
        if (backslashes % 2 === 0) return quote + 1;
        index = quote + 1;
    }
}

/** The index just past the JSON value starting at `start`, or -1 */
function skipValue(text, start) {
    const first = text.charCodeAt(start);
    if (first === 34) return skipString(text, start);
    if (first !== 123 && first !== 91) {
        let index = start;
        for (; index < text.length; index += 1) {
            const code = text.charCodeAt(index);
            if (code === 44 || code === 125 || code === 93 || code <= 32) break;
        }
        return index > start ? index : -1;
    }
    let depth = 0;
    for (let index = start; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code === 34) {
            index = skipString(text, index);
            if (index < 0) return -1;
            index -= 1;
        } else if (code === 123 || code === 91) {
            depth += 1;
        } else if (code === 125 || code === 93) {
            depth -= 1;
            if (depth === 0) return index + 1;
        }
    }
    return -1;
}

/**
 * {@link skipValue} over an object or array, handing the page a task now and then: a store is megabytes, and
 * one unbroken pass over it is a long task on a phone. Strings and scalars are skipped in one go (a string is
 * skipped by `indexOf`, which is quick however long it is).
 * @param {string} text - The text
 * @param {number} start - Index of the value's first character
 * @param {() => Promise<void>|null} slice - The clock
 * @returns {Promise<number>} Index after the value, or -1
 */
async function skipValueSliced(text, start, slice) {
    const first = text.charCodeAt(start);
    if (first !== 123 && first !== 91) return skipValue(text, start);
    let depth = 0;
    let steps = 0;
    for (let index = start; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code === 34) {
            index = skipString(text, index);
            if (index < 0) return -1;
            index -= 1;
        } else if (code === 123 || code === 91) {
            depth += 1;
        } else if (code === 125 || code === 93) {
            depth -= 1;
            if (depth === 0) return index + 1;
        }
        steps += 1;
        if (steps >= SKIP_STEPS) {
            steps = 0;
            const wait = slice();
            if (wait) await wait;
        }
    }
    return -1;
}

/** Characters a sliced skip runs between looks at the clock */
const SKIP_STEPS = 1 << 15;

/**
 * Walk the members of the object at `start`. `member` takes each member and answers where its value ends,
 * walking into it or skipping it as it likes.
 * @param {string} text - The text
 * @param {number} start - Index of `{`
 * @param {(keyStart: number, keyEnd: number, valueStart: number) => Promise<number>} member - Per member
 * @param {() => Promise<void>|null} slice - The clock
 * @returns {Promise<number>} Index after the closing brace
 * @throws {SyntaxError} On any other shape
 */
async function walkMembers(text, start, member, slice) {
    let at = skipSpace(text, start + 1);
    if (text.charCodeAt(at) === 125) return at + 1;
    for (;;) {
        if (text.charCodeAt(at) !== 34) throw new SyntaxError('Not an object member');
        const keyEnd = skipString(text, at);
        if (keyEnd < 0) throw new SyntaxError('Unterminated key');
        const colon = skipSpace(text, keyEnd);
        if (text.charCodeAt(colon) !== 58) throw new SyntaxError('No colon');
        const valueStart = skipSpace(text, colon + 1);
        const valueEnd = await member(at, keyEnd, valueStart);
        if (valueEnd < 0) throw new SyntaxError('Value does not end');
        at = skipSpace(text, valueEnd);
        const next = text.charCodeAt(at);
        if (next === 125) return at + 1;
        if (next !== 44) throw new SyntaxError('No comma');
        at = skipSpace(text, at + 1);
        const wait = slice();
        if (wait) await wait;
    }
}

/**
 * A 32-bit hash of a span of text (FNV-1a, then a finalizer so the low bits mix). It only decides where a
 * store is cut, never whether a part changed, so a collision costs nothing.
 * @param {string} text - The text
 * @param {number} from - First index
 * @param {number} to - Index to stop before
 * @returns {number} Unsigned 32-bit hash
 */
function keyHash(text, from, to) {
    let hash = 0x811c9dc5;
    for (let index = from; index < to; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x85ebca6b);
    hash ^= hash >>> 13;
    hash = Math.imul(hash, 0xc2b2ae35);
    hash ^= hash >>> 16;
    return hash >>> 0;
}

/**
 * A record's key as a string: the text between the quotes, unescaped only when it holds an escape.
 * @param {string} text - The text
 * @param {number} keyStart - Index of the opening quote
 * @param {number} keyEnd - Index just past the closing quote
 * @returns {string|null} The key, or null when it does not parse (it is then never hot)
 */
function keyName(text, keyStart, keyEnd) {
    const raw = text.slice(keyStart + 1, keyEnd - 1);
    if (!raw.includes('\\')) return raw;
    try {
        return JSON.parse(text.slice(keyStart, keyEnd));
    } catch {
        return null;
    }
}

/**
 * Where a payload's stores and records sit in its text. One pass, sliced: the root's members are skipped
 * except `stores`, which is walked store by store and record by record, and no value is passed over twice.
 * @param {string} text - Payload text
 * @returns {Promise<{stores: Array<{name: string, start: number, chars: number, starts: Array<number>,
 *   sizes: Array<number>, hashes: Array<number>, keys: Array<string|null>}>}|null>} The layout, or null when the
 *   text is not shaped as a payload (it is then one part)
 */
export async function scanPayload(text) {
    if (typeof text !== 'string' || !text) return null;
    const slice = createSlicer();
    const stores = [];
    let storesSeen = 0;
    const record = (starts, sizes, hashes, keys) => async (keyStart, keyEnd, valueStart) => {
        const valueEnd = await skipValueSliced(text, valueStart, slice);
        starts.push(keyStart);
        sizes.push(valueEnd - keyStart);
        hashes.push(keyHash(text, keyStart, keyEnd));
        keys.push(keyName(text, keyStart, keyEnd));
        return valueEnd;
    };
    const store = async (keyStart, keyEnd, valueStart) => {
        const starts = [];
        const sizes = [];
        const hashes = [];
        const keys = [];
        const valueEnd =
            text.charCodeAt(valueStart) === 123
                ? await walkMembers(text, valueStart, record(starts, sizes, hashes, keys), slice)
                : await skipValueSliced(text, valueStart, slice);
        if (valueEnd < 0) return valueEnd;
        stores.push({
            name: JSON.parse(text.slice(keyStart, keyEnd)),
            start: keyStart,
            chars: valueEnd - keyStart,
            starts,
            sizes,
            hashes,
            keys,
        });
        return valueEnd;
    };
    try {
        const root = skipSpace(text, 0);
        if (text.charCodeAt(root) !== 123) return null;
        const rootEnd = await walkMembers(
            text,
            root,
            async (keyStart, keyEnd, valueStart) => {
                if (text.slice(keyStart, keyEnd) === '"stores"' && text.charCodeAt(valueStart) === 123) {
                    storesSeen += 1;
                    return walkMembers(text, valueStart, store, slice);
                }
                return skipValueSliced(text, valueStart, slice);
            },
            slice
        );
        if (skipSpace(text, rootEnd) !== text.length || storesSeen !== 1) return null;
    } catch {
        return null;
    }
    return { stores };
}

/**
 * The largest power of two not above a value, at least 1.
 * @param {number} value - A positive number
 * @returns {number} Power of two
 */
function powerOfTwoBelow(value) {
    let result = 1;
    while (result * 2 <= value && result < 2 ** 30) result *= 2;
    return result;
}

/**
 * A store's divisor: about how many records go in one part, as a power of two (0: the whole store is one part).
 * Kept from the gist's manifest while the store stays within a factor of two of what that choice aims for, so
 * a store hovering at a boundary does not rewrite all its parts every push.
 * @param {number} count - Records in the store
 * @param {number} chars - The store's characters
 * @param {number} target - Characters a part aims for
 * @param {number|undefined} previous - The divisor the gist's manifest used, if any
 * @returns {number} Divisor
 */
export function chooseDivisor(count, chars, target, previous) {
    const ideal = chars > 0 ? (count * target) / chars : Infinity;
    const wanted = count < 2 || chars < target ? 0 : powerOfTwoBelow(ideal);
    if (!Number.isSafeInteger(previous) || previous < 0) return wanted;
    if (previous === 0) return chars < 2 * target ? 0 : wanted;
    if (count < 2 || chars < target / 2) return 0;
    if (ideal >= previous / 2 && ideal < previous * 2) return previous;
    return wanted;
}

/**
 * Cut a scanned payload into spans: a cut at each store, at each record over the big-record line, at each key
 * whose hash the store's divisor picks, and, for the stores `hot` names, at each hot/cold boundary.
 * @param {string} text - Payload text
 * @param {Object|null} scan - From {@link scanPayload}
 * @param {(store: Object) => number} divisorFor - Each store's divisor
 * @param {Map<string, Array<boolean>>|null} hot - Hot flags by store (see {@link chooseHotFlags}), or none
 * @returns {{spans: Array<{store: string|null, start: number, end: number}>, divisors: Record<string, number>}}
 *   Spans in order, covering the text exactly
 */
function cutSpans(text, scan, divisorFor, hot) {
    if (!scan) return { spans: [{ store: null, start: 0, end: text.length }], divisors: {} };
    const cuts = [{ at: 0, store: null }];
    const divisors = {};
    for (const store of scan.stores) {
        cuts.push({ at: store.start, store: store.name });
        const count = store.starts.length;
        const divisor = divisorFor(store);
        divisors[store.name] = divisor;
        const mask = divisor > 0 ? divisor - 1 : -1;
        const flags = hot?.get(store.name) ?? null;
        const edges = Array.isArray(flags) && flags.length === count ? flags : null;
        for (let index = 1; index < count; index += 1) {
            const big = store.sizes[index] > BIG_RECORD_CHARS || store.sizes[index - 1] > BIG_RECORD_CHARS;
            const byKey = mask >= 0 && (store.hashes[index] & mask) === 0;
            const edge = edges !== null && edges[index] !== edges[index - 1];
            if (big || byKey || edge) cuts.push({ at: store.starts[index], store: store.name });
        }
    }
    const spans = [];
    for (let index = 0; index < cuts.length; index += 1) {
        const end = index + 1 < cuts.length ? cuts[index + 1].at : text.length;
        // Strictly increasing by construction; a span that came out empty would mean the scan was wrong
        if (end <= cuts[index].at) return { spans: [{ store: null, start: 0, end: text.length }], divisors: {} };
        spans.push({ store: cuts[index].store, start: cuts[index].at, end });
    }
    return { spans, divisors };
}

/**
 * The cold cut of a scanned payload: stores, big records and key-hash cuts, no hot-record cuts.
 * @param {string} text - Payload text
 * @param {Object|null} scan - From {@link scanPayload}
 * @param {number} target - Characters a part aims for
 * @param {Record<string, number>|null} previous - Divisors to keep, by store
 * @returns {{spans: Array<{store: string|null, start: number, end: number}>, divisors: Record<string, number>}}
 *   Spans in order, covering the text exactly
 */
export function cutPayload(text, scan, target, previous = null) {
    return cutSpans(
        text,
        scan,
        (store) =>
            chooseDivisor(
                store.starts.length,
                store.chars,
                target,
                previous && Object.hasOwn(previous, store.name) ? previous[store.name] : undefined
            ),
        null
    );
}

/**
 * The cut a write uses. First the cold cut: the gist's scale and divisors kept where they still fit, the scale
 * raised while the payload would need more than {@link MAX_PARTS} parts, and lowered when it needs far fewer.
 * Then the hot-record cuts on top ({@link chooseHotFlags}), at that scale and with those divisors.
 *
 * The hot cuts never move the scale or a divisor: they are chosen after both, from their own budget. So a build
 * that makes them and one that does not settle on the same scale and divisors for the same payload and gist,
 * every cold part they share is named the same, and a hot cut never makes a store's cold parts bigger. Each hot
 * boundary adds at most one part, and the budget shrinks by however far the cold cut is over MAX_PARTS, so a
 * write never needs more than MAX_PARTS + HOT_CUT_BUDGET parts on account of them.
 * @param {string} text - Payload text
 * @param {Object|null} scan - From {@link scanPayload}
 * @param {Object|null} base - The gist's current split manifest, if any
 * @param {Record<string, number>|null} [previous] - Its divisors by store name (an encrypted manifest keys them)
 * @returns {{spans: Array<Object>, divisors: Record<string, number>, target: number}} The cut
 */
export function planCut(text, scan, base, previous = base?.divisors) {
    const cold = planColdCut(text, scan, base, previous);
    const budget = Math.max(0, MAX_PARTS + HOT_CUT_BUDGET - cold.spans.length);
    const hot = chooseHotFlags(scan, Math.min(HOT_CUT_BUDGET, budget));
    if (hot.size === 0) return cold;
    const cut = cutSpans(text, scan, (store) => cold.divisors[store.name], hot);
    return { ...cut, target: cold.target };
}

/**
 * The scale and divisors, from the cold cut alone: the whole cut of a build that makes no hot-record cuts.
 * @param {string} text - Payload text
 * @param {Object|null} scan - From {@link scanPayload}
 * @param {Object|null} base - The gist's current split manifest, if any
 * @param {Record<string, number>|null} previous - Its divisors by store name
 * @returns {{spans: Array<Object>, divisors: Record<string, number>, target: number}} The cold cut
 */
export function planColdCut(text, scan, base, previous = base?.divisors) {
    const baseTarget = Number(base?.target);
    let scale = 0;
    for (let at = 0; at <= MAX_SCALE; at += 1) {
        if (BASE_TARGET_CHARS * 2 ** at === baseTarget) scale = at;
    }
    const previousAt = (at) =>
        BASE_TARGET_CHARS * 2 ** at === baseTarget && previous && typeof previous === 'object' ? previous : null;
    let cut = cutPayload(text, scan, BASE_TARGET_CHARS * 2 ** scale, previousAt(scale));
    while (cut.spans.length > MAX_PARTS && scale < MAX_SCALE) {
        scale += 1;
        cut = cutPayload(text, scan, BASE_TARGET_CHARS * 2 ** scale, null);
    }
    if (scale > 0 && cut.spans.length < MAX_PARTS / 4) {
        const smaller = cutPayload(text, scan, BASE_TARGET_CHARS * 2 ** (scale - 1), null);
        if (smaller.spans.length <= MAX_PARTS / 2) {
            scale -= 1;
            cut = smaller;
        }
    }
    return { ...cut, target: BASE_TARGET_CHARS * 2 ** scale };
}

/**
 * A payload ready to be written in the split layout. The writer (`writeSyncGist`) asks it for a plan against
 * the gist's current manifest, then for the content of each part it has to send.
 * @param {string} text - Plaintext payload
 * @param {Object} [options] - Options
 * @param {string} [options.passphrase] - Seal every part with it
 * @param {boolean} [options.compress] - Gzip every part (where the browser can)
 * @returns {{layout: number, encrypted: boolean, text: string, plan: Function, pack: Function}} The source
 */
export function createSplitSource(text, { passphrase = '', compress = compressionAvailable() } = {}) {
    const encoding = compress ? 'gzip' : 'none';
    let scanned = null;
    let freshKeys = null;
    const digests = new Map();
    const packed = new Map();

    const scan = async () => {
        scanned ??= scanPayload(text);
        return scanned;
    };

    /** The keys to write with: the gist's own salt when this passphrase opens it, else one fresh salt */
    const keysFor = async (base) => {
        if (!passphrase) return null;
        const sealed = base?.encrypted;
        if (isSplitManifest(base) && sealed?.v === 2 && Number(sealed.iterations) === KDF_ITERATIONS) {
            try {
                const keys = await deriveSplitKeys(passphrase, sealed.salt, KDF_ITERATIONS);
                if (keys.check === sealed.check) return keys;
            } catch {
                /* an unusable salt: a fresh one below */
            }
        }
        freshKeys ??= deriveSplitKeys(passphrase, null, KDF_ITERATIONS);
        return freshKeys;
    };

    return {
        layout: SPLIT_LAYOUT,
        encrypted: Boolean(passphrase),
        text,

        /**
         * The parts this payload is written as, against the gist's current manifest.
         * @param {Object|null} base - The gist's current manifest (any layout), or null
         * @returns {Promise<{parts: Array<{f: string, h: string, n: number, c?: string, store: string|null,
         *   start: number, end: number}>, fields: Object, keys: Object|null}>} The parts in order, and the manifest
         *   fields that describe them
         */
        async plan(base) {
            const split = isSplitManifest(base) ? base : null;
            const keys = await keysFor(split);
            const scanned = await scan();
            // A store's name in the gist: in the clear for a plain gist, keyed for a sealed one, so neither file
            // names nor the manifest say which stores it holds
            const storeIds = new Map();
            for (const name of scanned?.stores.map((store) => store.name) ?? []) {
                storeIds.set(
                    name,
                    keys ? `k${(await partDigest(`toolasha-store/1\n${name}`, keys)).slice(0, 16)}` : name
                );
            }
            // The gist's divisors are read back by store name, whichever way it wrote them
            const listed = split?.divisors && typeof split.divisors === 'object' ? split.divisors : null;
            const previous = listed
                ? Object.fromEntries(
                      [...storeIds]
                          .filter(([, id]) => Object.hasOwn(listed, id))
                          .map(([name, id]) => [name, listed[id]])
                  )
                : null;
            const cut = planCut(text, scanned, split, previous);
            const divisors = Object.fromEntries(
                Object.entries(cut.divisors).map(([name, divisor]) => [storeIds.get(name) ?? name, divisor])
            );
            const label = hashLabel(encoding);
            const parts = [];
            let covered = 0;
            for (const span of cut.spans) {
                const memo = `${keys?.salt ?? ''}|${span.start}|${span.end}`;
                let hash = digests.get(memo);
                if (!hash) {
                    hash = await partDigest(label + text.slice(span.start, span.end), keys);
                    digests.set(memo, hash);
                }
                parts.push({
                    f: partFileName(span.store === null ? null : (storeIds.get(span.store) ?? 'store'), hash),
                    h: hash,
                    n: span.end - span.start,
                    ...(compress ? { c: 'gzip' } : {}),
                    store: span.store,
                    start: span.start,
                    end: span.end,
                });
                covered += span.end - span.start;
            }
            // The spans cover the text exactly, in order: reassembly gives back the text that was hashed
            if (covered !== text.length) throw new GistError('parse', 'The payload could not be split into parts.');
            const fields = {
                chunks: 0,
                layout: SPLIT_LAYOUT,
                target: cut.target,
                divisors,
                parts: parts.map(({ f, h, n, c }) => ({ f, h, n, ...(c ? { c } : {}) })),
                ...(keys
                    ? {
                          encrypted: {
                              v: 2,
                              algorithm: 'AES-256-GCM',
                              kdf: 'PBKDF2-SHA-256',
                              iterations: keys.iterations,
                              salt: keys.salt,
                              check: keys.check,
                          },
                      }
                    : {}),
            };
            return { parts, fields, keys };
        },

        /**
         * One part's file content: gzip, then seal when there is a passphrase.
         * @param {{f: string, start: number, end: number}} part - A part from `plan`
         * @param {Object|null} keys - The plan's keys
         * @returns {Promise<string>} The file's content
         */
        async pack(part, keys) {
            const memo = `${keys?.salt ?? ''}|${part.f}`;
            if (packed.has(memo)) return packed.get(memo);
            const piece = text.slice(part.start, part.end);
            let content;
            if (compress) {
                const bytes = await gzipText(piece);
                content = keys ? await sealPart(bytes, keys) : bytesToBase64(bytes);
            } else {
                content = keys ? await sealPart(new TextEncoder().encode(piece), keys) : piece;
            }
            packed.set(memo, content);
            return content;
        },
    };
}

/**
 * A split revision, to be written back exactly as it was: its manifest's part list and its files' packed
 * contents, never opened. For putting back a revision this device cannot decrypt or read (sync-manager
 * `_restoreReplaced`), so it keeps that revision's layout whatever this device's setting says.
 * @param {Object} manifest - The revision's split manifest
 * @param {Array<string>} contents - Its part files' contents, in the manifest's order
 * @returns {{layout: number, encrypted: boolean, plan: Function, pack: Function}} A source `writeSyncGist` takes
 */
export function createVerbatimSplitSource(manifest, contents) {
    if (!isSplitManifest(manifest) || !Array.isArray(contents) || contents.length !== manifest.parts.length) {
        throw new GistError('parse', 'The sync gist’s part list does not match its files.');
    }
    const byName = new Map(manifest.parts.map((part, index) => [part.f, contents[index]]));
    const parts = manifest.parts.map((part) => ({ ...part, store: null }));
    const { layout, target, divisors, parts: entries, encrypted } = manifest;
    return {
        layout: SPLIT_LAYOUT,
        encrypted: Boolean(encrypted),
        async plan() {
            return {
                parts,
                fields: {
                    chunks: 0,
                    layout,
                    ...(target !== undefined ? { target } : {}),
                    ...(divisors !== undefined ? { divisors } : {}),
                    parts: entries,
                    ...(encrypted ? { encrypted } : {}),
                },
                keys: null,
            };
        },
        async pack(part) {
            return byName.get(part.f);
        },
    };
}

/**
 * Put a split gist's payload back together: open every part, check it against the manifest, join them.
 * @param {Object} manifest - The gist's split manifest
 * @param {Array<string>} contents - Each part's file content, in the manifest's order
 * @param {string} passphrase - This device's passphrase ('' for none)
 * @returns {Promise<string>} The payload text
 * @throws {GistError} `passphrase` without the passphrase or with another one, `parse` for a part that is not
 *   what the manifest says
 */
export async function unpackSplit(manifest, contents, passphrase) {
    if (!isSplitManifest(manifest) || !Array.isArray(contents) || contents.length !== manifest.parts.length) {
        throw new GistError('parse', 'The sync gist’s part list does not match its files.');
    }
    let keys = null;
    if (manifest.encrypted) {
        if (!passphrase) {
            throw new GistError(
                'passphrase',
                'This sync gist is encrypted, and no sync passphrase is set on this device.'
            );
        }
        const sealed = manifest.encrypted;
        if (sealed.v !== 2 || (sealed.algorithm !== undefined && sealed.algorithm !== 'AES-256-GCM')) {
            throw new GistError('parse', 'The sync gist’s encryption record is incomplete. Push again to replace it.');
        }
        keys = await deriveSplitKeys(passphrase, sealed.salt, Number(sealed.iterations));
        if (typeof sealed.check === 'string' && sealed.check !== keys.check) {
            throw new GistError(
                'passphrase',
                'The gist could not be decrypted — the sync passphrase here does not match the one it was pushed with.'
            );
        }
    }
    const texts = [];
    for (let index = 0; index < contents.length; index += 1) {
        const part = manifest.parts[index];
        const content = contents[index];
        let piece;
        try {
            if (part.c === 'gzip') {
                const bytes = keys ? await openPart(content, keys) : base64ToBytes(content);
                piece = await gunzipToText(bytes);
            } else if (part.c === undefined) {
                piece = keys ? new TextDecoder().decode(await openPart(content, keys)) : content;
            } else {
                throw new GistError('parse', `A part of the sync gist uses an encoding this build does not read.`);
            }
        } catch (error) {
            if (error instanceof GistError) throw error;
            throw new GistError('parse', 'A part of the sync gist could not be unpacked. Push again to replace it.');
        }
        const label = hashLabel(part.c === 'gzip' ? 'gzip' : 'none');
        if (piece.length !== part.n || (await partDigest(label + piece, keys)) !== part.h) {
            throw new GistError(
                'parse',
                'A part of the sync gist does not match its manifest — it looks corrupted or edited by hand.'
            );
        }
        texts.push(piece);
    }
    return texts.join('');
}

export default {
    createSplitSource,
    createVerbatimSplitSource,
    unpackSplit,
    scanPayload,
    cutPayload,
    planCut,
    chooseDivisor,
    hotRecordFlags,
    chooseHotFlags,
    planColdCut,
    isHotWriteKey,
};
