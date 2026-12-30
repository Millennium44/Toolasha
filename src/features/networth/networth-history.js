/**
 * Networth History Tracker
 * Records hourly snapshots of networth breakdown to IndexedDB.
 * Used by the networth history chart for trend visualization.
 */

import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import connectionState from '../../core/connection-state.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { createChunkedHistory, registerCharacterScopedPrefix, timeChunkId } from '../../utils/chunked-history.js';
import { onSyncPullApplied, registerSyncMerge, registerSyncRetention } from '../../utils/sync-merge-registry.js';
import { initExclusions } from './networth-exclusions.js';
import networthMovers, { buildRows, exclusionsOf, MOVERS_PREFIX } from './networth-movers.js';
import { recordRepriced } from './networth-repriced.js';
import {
    diffSignatures,
    buildMarker,
    rebasedWithoutSteps,
    levelAcrossPriceSources,
    withoutSteps,
    mergeMarkers,
    withoutChangesHeldBy,
    relevanceContext,
    ruleOf,
    withRuleVersions,
    sealWideningRepair,
    valuedUnderOldRule,
    ruleKey,
} from './networth-markers.js';
import { withoutHouseSpikes } from './networth-house-spikes.js';
import { afterTaxSeries } from './networth-after-tax.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';

const STORE_NAME = 'networthHistory';

/** What this device last saw the valuation settings at, per character: `networthMarkerState_<id>`. Device-only. */
const MARKER_STATE_PREFIX = 'networthMarkerState';
/** That this device ran the one-time marker repair for a character: `networthMarkerRepair_<id>`. Device-only. */
const MARKER_REPAIR_PREFIX = 'networthMarkerRepair';
/** The include switch whose 3.92.0 widening the seal scroll repair marks */
const LAB_SWITCH = 'networth_includeLabyrinthTokens';
const SNAPSHOT_INTERVAL = 60 * 60 * 1000; // 1 hour
/** Hourly readings in a row that may be skipped for unpriced chests before one is recorded anyway */
const MAX_CONTAINER_SKIPS = 2;
/**
 * The recorded figures besides `total` that compaction compares. A move between them (coins into a buy listing,
 * for one) leaves the total as it was, and the reading that shows it is not a repeat.
 */
const COMPOSITION_FIELDS = [
    'nonExcluded',
    'gold',
    'inventory',
    'equipment',
    'listings',
    'house',
    'abilities',
    'guildShrines',
    'tax',
];
const MAX_DETAIL_SNAPSHOTS = 25; // ~24h of hourly snapshots + 1 buffer

/** A detail snapshot is taken in the same call as its reading, so their times are this close */
const DETAIL_MATCH_MS = 5000;

/**
 * The stem of the item-level detail snapshot keys, `networthDetail_<id>_<t>`.
 *
 * Registered as character-scoped because `networthHistory`'s budget is sized
 * per character and counts these twenty-five beside the series chunks (see
 * `STORE_KEY_BUDGETS` in `core/storage.js`). They are not a `ChunkedHistory`,
 * so nothing else tells the budget check they belong to a character — and the
 * rolling window drops them with fire-and-forget deletes, so a delete that
 * never lands is precisely the growth the budget exists to notice.
 */
const DETAIL_PREFIX = 'networthDetail';
registerCharacterScopedPrefix(STORE_NAME, DETAIL_PREFIX);
// `networthMarkerState_<id>` is one key a character and is not registered here: the per-character count reads
// `<prefix>_<id>_<chunk>` keys only, so it would not be counted, and one small record does not need a budget

/**
 * A detail snapshot key's character and time; anything else is null. The pre-split
 * `networthDetail_<id>` array key is deliberately not a member of the window: counted
 * there it would be dropped as the 26th key whatever it held. `supersededBy` alone
 * retires it, by value (see the retention rule below).
 * @param {string} key - Storage key
 * @returns {{group: string, order: number}|null} The character's window and the snapshot time
 */
function parseDetailKey(key) {
    const match = /^networthDetail_(.+)_(\d+)$/.exec(key);
    return match ? { group: match[1], order: Number(match[2]) } : null;
}

/**
 * Whether the pre-split networth array is redundant given the keys in play: every entry's snapshot key is
 * present, or the entry is older than the keep-window the snapshot keys already fill (it would be pruned anyway).
 * An array that is not a list of timed entries is left alone.
 * @param {string} key - A `networthDetail_` key
 * @param {*} value - Its value
 * @param {string[]} keys - Every key in play
 * @returns {boolean} True if nothing would be lost by leaving the array out
 */
function legacyDetailSuperseded(key, value, keys) {
    const legacy = /^networthDetail_([0-9a-zA-Z]+)$/.exec(key);
    if (!legacy || !Array.isArray(value)) return false;
    const times = [];
    for (const k of keys) {
        const parsed = k === key ? null : parseDetailKey(k);
        if (parsed && parsed.group === legacy[1]) times.push(parsed.order);
    }
    const present = new Set(times);
    times.sort((a, b) => b - a);
    const windowStart = times.length >= MAX_DETAIL_SNAPSHOTS ? times[MAX_DETAIL_SNAPSHOTS - 1] : -Infinity;
    return value.every((entry) => {
        const t = entry?.t;
        if (typeof t !== 'number') return true;
        return present.has(t) || t < windowStart;
    });
}

/*
 * The rolling window, told to sync. Without it a snapshot dropped here stayed
 * in the gist — the upload merge keeps every key only the gist holds — and
 * every pull wrote it back, to be dropped again on the next load.
 */
registerSyncRetention({
    store: STORE_NAME,
    prefix: `${DETAIL_PREFIX}_`,
    parse: parseDetailKey,
    keep: MAX_DETAIL_SNAPSHOTS,
    // The pre-split array key is superseded once `_loadDetailHistory` has migrated it: every entry then has a
    // snapshot key. It was left to sync's usual rules, which never drop a key — the gist kept the copy an old
    // build uploaded, every pull wrote it back whole, and the next load migrated and deleted it again. Judged by
    // value, not by "the character has some snapshot key": a fresh install writes one before its first pull, and
    // that must not discard an array whose entries were never migrated.
    supersededBy: legacyDetailSuperseded,
    // Dropped from a download and an upload, never deleted here by a pull: a device still holding the array
    // unmigrated must let `_loadDetailHistory` fold it into snapshot keys first
    keepLocal: (key) => /^networthDetail_[0-9a-zA-Z]+$/.test(key) && !/^networthDetail_.+_\d+$/.test(key),
});

/*
 * A detail snapshot is written once, under a key that names its own timestamp, and
 * never edited: two copies of one key are the same snapshot, so either is right and
 * this device's wins. That makes a pull of a snapshot key safe under a running page —
 * the only reader is the in-memory `detailHistory` (the 24h diff and the gold-sources
 * window), which reads the keys again on the next load and is display only, every
 * writer either sets a new key or deletes one (a delete of a key already gone is
 * harmless), and nothing writes `detailHistory` back over storage. So these keys take
 * a pull without a reload. The pre-split array key is not a snapshot key and stays
 * unregistered: `_loadDetailHistory` migrates and deletes it, which a pull must not
 * race.
 */
registerSyncMerge({
    store: STORE_NAME,
    match: (key) => parseDetailKey(key) !== null,
    merge: (local, incoming) => local ?? incoming,
    label: 'Networth detail snapshots',
    liveSafe: true,
});

/** Beyond this age, the history is thinned rather than kept point for point */
const RETENTION_FULL_MS = 365 * 24 * 60 * 60 * 1000;

/** One point per day is all a year-old trend can usefully say */
const TAIL_BUCKET_MS = 24 * 60 * 60 * 1000;

/** A hard ceiling under the thinning, so nothing can grow without bound */
const MAX_HISTORY_POINTS = 12000;

/** Gap threshold for chart line breaks (2 hours) */
export const GAP_THRESHOLD_MS = 2 * 60 * 60 * 1000;

/**
 * The compact series, one record per calendar month.
 *
 * The whole series — up to `MAX_HISTORY_POINTS` of them — used to be rewritten
 * every hour to append one point, and a year of history is most of a megabyte.
 * A month's record holds the points recorded since the month began, so the
 * hourly write is that month and nothing else; every earlier month is settled
 * and never touched again.
 *
 * A month rather than something finer because the points are small and there are
 * a lot of them: the key count has to stay inside `STORE_KEY_BUDGETS`, which
 * this store already spends on twenty-five item-level detail snapshots.
 *
 * The prefix deliberately does not begin `networth_`, which the account view
 * scans for character ids (`account-data.js`) and `character-key.js` matches
 * against `^networth_[0-9a-zA-Z]+$` when deciding who adopts legacy data. A
 * chunked key under that prefix would read as a character called
 * `<id>_2026-08`.
 */
const SERIES_PREFIX = 'networthSeries';

/**
 * Which chunk a series point belongs to. Named so an appending caller can hand the
 * store the same id without reaching into it.
 * @param {Object} point - A history point
 * @returns {string} Chunk id
 */
const pointChunkId = (point) => timeChunkId(point?.t, 'month');

const seriesStore = createChunkedHistory({
    storeName: STORE_NAME,
    prefix: SERIES_PREFIX,
    legacyKey: (charId) => `networth_${charId}`,
    groupOf: pointChunkId,
    compare: (a, b) => (a?.t || 0) - (b?.t || 0),
    // The year-old tail is thinned to one point a day by `pruneHistory`. A union with a peer's copy of a
    // month brings the thinned points back (the peer, or the gist, still holds them), and this device
    // thins them again on its next load: a pull that never settles
    pruneEntries: (points) => pruneHistory(points),
    // Points are only ever added; a removal (a compaction, the chart's delete button) is a tombstone, and both
    // the months and the deletions key are written folded, so a pull lands under the running page
    liveSafe: true,
    label: 'NetworthHistory',
});

export { SERIES_PREFIX, seriesStore };

/**
 * Keep the recent year whole and the rest as a daily outline.
 *
 * The alternative retentions are both wrong: dropping everything past a cutoff
 * loses the only record of what the account looked like a year ago, and keeping
 * every hourly point forever means an ever-growing array rewritten on every
 * snapshot. A day is the finest resolution anyone reads a year-old trend at.
 *
 * @param {Array<Object>} history - Snapshots, oldest first
 * @param {number} [now] - Clock, injectable for tests
 * @returns {Array<Object>} Retained snapshots, oldest first
 */
export function pruneHistory(history, now = Date.now()) {
    if (!Array.isArray(history) || history.length === 0) return [];

    const cutoff = now - RETENTION_FULL_MS;
    const tail = [];
    const recent = [];
    let lastBucket = null;

    for (const point of history) {
        if (!point || typeof point.t !== 'number') continue;
        if (point.t >= cutoff) {
            recent.push(point);
            continue;
        }
        // A point that carries a setting-change marker is the only record of its step: thinning must not
        // drop it, or every older total would regain the step in a growth figure
        if (point.marker) {
            tail.push(point);
            continue;
        }
        const bucket = Math.floor(point.t / TAIL_BUCKET_MS);
        if (bucket !== lastBucket) {
            tail.push(point);
            lastBucket = bucket;
        }
    }

    const pruned = tail.concat(recent);
    if (pruned.length <= MAX_HISTORY_POINTS) return pruned;

    // Over the cap the oldest go, and the steps their markers carry move to the oldest point that stays, so no
    // surviving total regains one. A change already on that point is not added twice
    const kept = pruned.slice(pruned.length - MAX_HISTORY_POINTS);
    let carried = null;
    for (const point of pruned.slice(0, pruned.length - MAX_HISTORY_POINTS)) {
        if (point.marker) carried = mergeMarkers(carried, point.marker);
    }
    const toCarry = withoutChangesHeldBy(carried, kept[0].marker);
    if (toCarry) kept[0] = { ...kept[0], marker: mergeMarkers(toCarry, kept[0].marker) };
    return kept;
}

/** A reading this many times both its neighbors is a price fault, not a balance */
const SPIKE_FACTOR = 100;
/** ...when the balance is back within this long */
const SPIKE_MAX_MS = 48 * 60 * 60 * 1000;
/** ...and it is at least this much: a new character's first coins can move a hundredfold for real */
const SPIKE_MIN_TOTAL = 1e9;

/** Readings looked at on each side, so a real one between two faulty low ones is not taken for the fault */
const SPIKE_NEIGHBORS = 5;

/** The middle total (the higher of two middles) of the readings around a run, the run itself left out */
function typicalAround(history, from, to) {
    const around = [
        ...history.slice(Math.max(0, from - SPIKE_NEIGHBORS), from),
        ...history.slice(to, to + SPIKE_NEIGHBORS),
    ];
    const totals = around.map((point) => point.total).sort((a, b) => a - b);
    return totals[Math.floor(totals.length / 2)];
}

/**
 * The history without the readings that cannot be real: one or more in a row, each at least {@link SPIKE_FACTOR}
 * times the reading before them, the reading after them and the middle one of those around them, over within
 * {@link SPIKE_MAX_MS}. Nothing in the game takes away 99% of what a character owns, back to where it was, in two days. A total that rose and stayed, the
 * newest reading (nothing after it yet) and any reading a setting change explains (a marker on it or on the one
 * after) are kept. For reading only: the stored points are never changed.
 * @param {Array<Object>} history - Snapshots, oldest first
 * @returns {Array<Object>} The same array when nothing is left out
 */
export function withoutSpikes(history) {
    const kept = [];
    let i = 0;
    while (i < history.length) {
        const before = kept[kept.length - 1]?.total;
        const floor = Math.max(SPIKE_MIN_TOTAL, before * SPIKE_FACTOR);
        let end = i;
        let lowest = Infinity;
        while (before > 0 && end < history.length && history[end].total >= floor && !history[end].marker) {
            lowest = Math.min(lowest, history[end].total);
            end += 1;
        }
        const after = history[end];
        const spike =
            end > i &&
            after?.total > 0 &&
            !after.marker &&
            lowest >= after.total * SPIKE_FACTOR &&
            lowest >= typicalAround(history, i, end) * SPIKE_FACTOR &&
            after.t - history[i].t <= SPIKE_MAX_MS;
        if (spike) {
            i = end;
            continue;
        }
        // Not a spike: the whole run stays, so a long plateau is walked once
        const upTo = Math.max(end, i + 1);
        while (i < upTo) kept.push(history[i++]);
    }
    return kept.length === history.length ? history : kept;
}

class NetworthHistory {
    constructor() {
        this.history = [];
        this.detailHistory = [];
        this.characterId = null;
        this.timerRegistry = createTimerRegistry();
        this.networthFeature = null;
        /** `{t, settings}` of the last reading stored on this device, or null before the first */
        this.markerState = null;
        /** The stored state could not be read: nothing is marked against it or written over it */
        this._markerStateUnread = false;
        /** Whether a reading has been passed over for it */
        this._markerStateSkipped = false;
        /** The state to write once the point that moved it is on disk */
        this._markerStateToPersist = null;
        /**
         * The seal scroll repair waits for this load's first reading: the device's last reading was under a build
         * without the seals, so the reading that widens is still to come. Memory only; nothing is stored for it.
         */
        this._sealRepairWaiting = false;
        /**
         * Bumped whenever the character changes. `initialize()` crosses several
         * awaits — a chunked-history load, the detail snapshots' IndexedDB round
         * trips, the first hourly snapshot — and a character switch that lands
         * mid-flight must not let that stale continuation resume: without this,
         * it would overwrite `this.history` with the departing character's rows
         * and then save them under whichever character is current by the time it
         * wakes up, which can be someone else entirely.
         */
        this._generation = 0;
        /** Hourly readings skipped in a row because the chests were not priced */
        this._containerSkips = 0;
        /** The `_generation` whose skipped reading is being waited for, or null */
        this._waitingGeneration = null;
        /** The character whose stored history is in memory, or null while none is */
        this._readyFor = null;
        /** Whether a reading was taken since it was loaded */
        this._hasReading = false;
        /** One-shot callbacks, see {@link onceUpdated} */
        this._updateWaiters = new Set();
    }

    /** @returns {boolean} Whether the current character's history is loaded, so that an empty one is really empty */
    isReady() {
        return this._readyFor !== null && this._readyFor === dataManager.getCurrentCharacterId();
    }

    /** @returns {boolean} Whether the first reading since the load is taken; it can wait for the chest values */
    hasReading() {
        return this._hasReading;
    }

    /**
     * Call back once, at the next of two moments: the stored history is in memory, or the first reading after that
     * is taken. Ask {@link isReady} and {@link hasReading} which it was.
     * @param {Function} callback - Called without arguments
     * @returns {Function} Stops waiting
     */
    onceUpdated(callback) {
        const waiter = { callback };
        this._updateWaiters.add(waiter);
        return () => this._updateWaiters.delete(waiter);
    }

    /** @private */
    _announceUpdate() {
        const waiters = [...this._updateWaiters];
        this._updateWaiters.clear();
        for (const { callback } of waiters) {
            try {
                callback();
            } catch (error) {
                console.error('[NetworthHistory] A reader failed after an update:', error);
            }
        }
    }

    /**
     * @param {number} t - Snapshot timestamp
     * @returns {string} The key that one detail snapshot lives under
     */
    _detailKey(t) {
        return `${DETAIL_PREFIX}_${this.characterId}_${t}`;
    }

    /** @returns {string} The pre-split key that held the whole detail array */
    _legacyDetailKey() {
        return `${DETAIL_PREFIX}_${this.characterId}`;
    }

    /**
     * Initialize the history tracker
     * @param {Object} networthFeature - Reference to NetworthFeature instance (for currentData)
     */
    async initialize(networthFeature) {
        this.networthFeature = networthFeature;
        this.characterId = dataManager.getCurrentCharacterId();

        if (!this.characterId) {
            console.warn('[NetworthHistory] No character ID available');
            return;
        }

        const generation = this._generation;
        let started = null;
        try {
            started = await this._start(generation);
        } finally {
            // Also after a load that failed: whoever waits for it would wait for good
            if (this._generation === generation) {
                this._readyFor = this.characterId;
                this._announceUpdate();
            }
        }
        if (!started) return;
        if (!started.waits) await started.first;
        else started.first.catch((error) => console.warn('[NetworthHistory] First reading failed:', error));
    }

    /**
     * Load what is stored, start the hourly timer and ask for the first reading.
     * @param {number} generation - The `_generation` it is for
     * @returns {Promise<{first: Promise<void>, waits: boolean}|null>} The first reading, and whether it has to wait for
     *   the chests; null when the character changed meanwhile
     * @private
     */
    async _start(generation) {
        // Load existing history from storage, thinning anything past retention.
        // Done on load rather than only on write so a history that grew under an
        // older build is brought back inside budget without waiting an hour.
        // Thinning drops points out of the oldest months entirely, and the save
        // that follows deletes those months' records.
        const loaded = await seriesStore.load(this.characterId);
        // A switch landed while the read was in flight: these rows are the
        // departing character's, and `disable()` has already reset the fields
        // this would otherwise refill under whoever is current now
        if (this._generation !== generation) return null;
        this.history = pruneHistory(loaded);
        if (this.history.length !== loaded.length) {
            seriesStore.save(this.characterId, this.history);
        }

        // Load existing detail history from storage. The character is passed in
        // rather than read off `this`: the load writes as well as reads (it
        // migrates the legacy key and trims an overgrown window), and those
        // writes happen after awaits that a character switch can land inside.
        const detailHistory = await this._loadDetailHistory(generation, this.characterId);
        if (this._generation !== generation) return null;
        this.detailHistory = detailHistory;

        // The per-item maps behind the "what moved" view; a failure there costs that view and nothing else
        await networthMovers.load(this.characterId);
        if (this._generation !== generation) return null;

        // The valuation settings as of the last reading, to find a change made while the page was closed
        this.markerState = await this._loadMarkerState(this.characterId);
        if (this._generation !== generation) return null;

        // Once per character on this device: mark the jump the seal-scroll widening left in growth
        await this._repairSealWidening(generation, this.characterId);
        if (this._generation !== generation) return null;

        // The hourly timer first, so a first reading stuck waiting on the chest calculator cannot delay it
        this._containerSkips = 0;
        const intervalId = setInterval(() => this.takeSnapshot(false, true), SNAPSHOT_INTERVAL);
        this.timerRegistry.registerInterval(intervalId);

        // An immediate first snapshot. Not awaited while it has to wait for the chests: what starts after the
        // history must not hang on a calculator that may never answer
        const waits = this.networthFeature?.currentData?.containersPending === true;
        return { first: this.takeSnapshot(), waits };
    }

    /**
     * @param {string} characterId - Whose state
     * @returns {Promise<{t: number, settings: Object}|null>} The stored state, or null when none or unreadable
     *   (`_markerStateUnread` tells which)
     * @private
     */
    async _loadMarkerState(characterId) {
        try {
            const probed = await storage.tryGet(`${MARKER_STATE_PREFIX}_${characterId}`, STORE_NAME);
            this._markerStateUnread = !probed;
            const state = probed?.found ? probed.value : null;
            // A state an older build wrote has no coverage versions: it is read by when it was stored
            return state && Number.isFinite(state.t) && state.settings && typeof state.settings === 'object'
                ? { ...state, settings: withRuleVersions(state.settings, state.t) }
                : null;
        } catch (error) {
            console.warn('[NetworthHistory] Reading the marker state failed:', error);
            this._markerStateUnread = true;
            return null;
        }
    }

    /**
     * The marker for the reading about to be stored, when the settings it was valued under differ from the
     * last reading's. Also advances the remembered settings, so a change is marked once. Never throws.
     *
     * A change another device already marked at a later point (its point reached this one through a pull) is
     * not marked again. A change flipped on and off between readings leaves no difference and no marker.
     * @param {Object} snapshot - The point being taken (not yet in the history)
     * @param {Object} data - The calculation it came from
     * @returns {Object|null} The marker, or null
     * @private
     */
    _markerFor(snapshot, data) {
        try {
            const signature = data.valuation;
            this._markerStateToPersist = null;
            // Unread is not "first reading": adopted as one, a change made since the stored state is lost
            if (!signature || this._markerStateUnread) return null;
            const before = this.markerState;
            // Advanced in memory now, so a second reading in this session cannot mark the change again; it is
            // written to storage only once the point carrying the marker has landed (see takeSnapshot)
            this.markerState = { t: snapshot.t, settings: signature };
            this._markerStateToPersist = this.markerState;
            if (!before) return null;

            const changes = diffSignatures(
                before.settings,
                signature,
                relevanceContext(data, this._isIronCow())
            ).filter(
                (change) =>
                    !this.history.some(
                        (point) =>
                            // A coverage change is one event wherever it was marked (another device, or the repair)
                            (point.t > before.t || ruleOf(change.id) !== null) &&
                            point.marker?.changes?.some((m) => m.id === change.id && m.to === change.to)
                    )
            );
            if (changes.length === 0) return null;

            const prevPoint = this.history[this.history.length - 1] || null;
            const last = networthMovers.last;
            // The reading before has to be the one the item map is of, or the step would measure something else
            const prevRecord = prevPoint && last && last.t === prevPoint.t ? last : null;
            return buildMarker({
                changes,
                prevRecord,
                current: {
                    rows: buildRows(data).rows,
                    ...exclusionsOf(data),
                    switchedBooks: data.valuationFacts?.switchedBooks,
                    bookTax: this._isIronCow() ? 0 : data.valuationFacts?.bookTax,
                },
                prevTotal: prevPoint ? prevPoint.total : null,
                total: snapshot.total,
                prevT: prevPoint ? prevPoint.t : null,
            });
        } catch (error) {
            console.warn('[NetworthHistory] Marking a setting change failed:', error);
            return null;
        }
    }

    /**
     * The 3.92.0 release made "Include labyrinth tokens" value the seal scrolls without a setting changing, so the
     * reading where they first counted carries no marker and its step counts as growth. Found from this device's item
     * maps by {@link sealWideningRepair}, which answers with no repair on any doubt; the marker it builds goes on that
     * point in the usual shape, so every reader of markers takes the step out once.
     *
     * Runs once per character on this device: `networthMarkerRepair_<id>` (device-only, sync-ownership.js) records
     * that it ran, written once the repaired point is on disk, or at once when there was nothing to repair. Not
     * recorded when the history, a map or the stored state could not be read, so the next load tries again. A second
     * run finds the marker and stops. A backup restore that brings the series back without the record clears it
     * (`ONE_TIME_REPAIRS` in full-backup.js).
     *
     * A device whose last reading was under a build without the seals (an older build's stored state, and its newest
     * map holding a seal at 0 beside a priced token) has no widened reading yet: nothing is recorded, and the repair
     * runs again on this load's first reading, the one that widens (`ownReading`). Read as version 1 from when it
     * was stored, the older state would not mark that step either.
     * @param {number} generation - The `_generation` this load belongs to
     * @param {string} characterId - Whose history
     * @param {Object|null} [ownReading] - The item map of this load's first reading, when the repair waited for it
     * @returns {Promise<void>}
     * @private
     */
    async _repairSealWidening(generation, characterId, ownReading = null) {
        const stale = () => this._generation !== generation || this.characterId !== characterId;
        const doneKey = `${MARKER_REPAIR_PREFIX}_${characterId}`;
        const recordDone = () =>
            Promise.resolve(storage.set(doneKey, { seals: true, at: Date.now() }, STORE_NAME)).catch(() => {});
        try {
            if (!networthMovers.ready || networthMovers.characterId !== characterId) return;
            // An unread history is empty here, which is not an answer, so not done
            if (seriesStore.wasUnreadable(characterId)) return;
            const done = await storage.get(doneKey, STORE_NAME, null);
            if (stale() || done?.seals === true) return;
            const keys = networthMovers.index.map((entry) => `${MOVERS_PREFIX}_${characterId}_${entry.t}`);
            const read = keys.length > 0 ? await storage.getMany(keys, STORE_NAME) : new Map();
            if (stale()) return;
            const records = keys.map((key) => read.get(key)).filter((record) => record && record.cid === characterId);
            // The jump may be in a map that did not read: what the others show can be marked, "nothing" cannot be kept
            const someUnread = keys.some((key) => !read.get(key));
            // This load's own reading: its map is in memory, and its write may not have reached the disk yet
            if (ownReading?.cid === characterId && !records.some((record) => record.t === ownReading.t)) {
                records.push(ownReading);
            }
            // No map read (none kept yet, or a load that failed and left an empty index): not an answer, so not done
            if (records.length === 0) return;

            const found = sealWideningRepair(records, this.history, ownReading ? { widenedAt: ownReading.t } : {});
            if (found.state === 'none' && !ownReading && (await this._lastReadingUnwidened(characterId, records))) {
                if (!stale()) this._sealRepairWaiting = true;
                return;
            }
            if (stale()) return;
            if (found.state !== 'repair') {
                if (!someUnread || found.state === 'already') recordDone();
                return;
            }
            const idx = this.history.findIndex((point) => point.t === found.t);
            if (idx === -1) return;
            const old = this.history[idx];
            // Another marker on the same reading keeps its own figures; the raw move is already on it
            const marker = old.marker ? mergeMarkers(old.marker, { ...found.marker, raw: null }) : found.marker;
            this.history[idx] = { ...old, marker };
            // Awaited (to queue time) so the first reading's save that follows builds on this one
            await seriesStore.save(characterId, this.history, {
                changedChunks: pointChunkId(old),
                // The unmarked copy is tombstoned wherever it sits, so a peer or the gist cannot hand it back
                deleted: [old],
                onLanded: (landed) => {
                    if (landed === true && !stale()) recordDone();
                },
            });
        } catch (error) {
            console.warn('[NetworthHistory] Marking the seal scroll step failed:', error);
        }
    }

    /**
     * Whether this device's last reading was under a build that did not value the seal scrolls: its newest item map
     * holds a seal at 0 beside a priced token, and the stored valuation state has no labyrinth coverage version
     * (written by a build before versions existed). Either missing answers false.
     * @param {string} characterId - Whose state
     * @param {Array<Object>} records - This device's item maps
     * @returns {Promise<boolean>} True on both pieces of evidence
     * @private
     */
    async _lastReadingUnwidened(characterId, records) {
        const newest = records.reduce((a, b) => (b.t > a.t ? b : a));
        if (!valuedUnderOldRule(newest)) return false;
        const probed = await storage.tryGet(`${MARKER_STATE_PREFIX}_${characterId}`, STORE_NAME);
        if (!probed) throw new Error('the stored marker state could not be read');
        const settings = probed.value?.settings;
        return Boolean(settings) && typeof settings === 'object' && !Number.isFinite(settings[ruleKey(LAB_SWITCH)]);
    }

    /** @returns {boolean} Whether this is an Iron Cow character; false when it cannot be told */
    _isIronCow() {
        try {
            return isIronCowCharacter() === true;
        } catch {
            return false;
        }
    }

    /**
     * Settings changed since the last stored reading, not yet marked on any point.
     * @param {Object} [data] - The live calculation
     * @returns {Array<{id: string, from: *, to: *}>} Changes; empty when none or nothing to compare
     */
    pendingChanges(data = this.networthFeature?.currentData) {
        if (!this.markerState || !data?.valuation) return [];
        return diffSignatures(this.markerState.settings, data.valuation, relevanceContext(data, this._isIronCow()));
    }

    /**
     * The detail snapshots, one key each, migrating anything left in the old
     * single-array key.
     *
     * The array was rewritten whole on every hourly snapshot — twenty-five
     * item-level maps of an entire inventory, to append one of them. Per-snapshot
     * keys make the hourly write the one snapshot that is new.
     *
     * Every key is built from the `characterId` handed in, not from `this`, and
     * every write is gated on the generation this load started in. Both awaits
     * below are wide enough for a character switch to land inside, and reading
     * `this.characterId` after one meant the departing character's snapshots
     * were written under the *arriving* character's keys — and the arriving
     * character's own legacy record deleted before it was ever migrated.
     *
     * @param {number} generation - The `_generation` this load belongs to
     * @param {string} characterId - Who these snapshots belong to
     * @returns {Promise<Array<{t: number, items: Object}>>} Snapshots, oldest first
     * @private
     */
    async _loadDetailHistory(generation, characterId) {
        const legacyKey = `networthDetail_${characterId}`;
        const detailKey = (t) => `${legacyKey}_${t}`;
        const legacy = await storage.get(legacyKey, STORE_NAME, null);
        if (this._generation !== generation) return [];

        // Migrate the pre-split array into snapshot keys, then read the window as a whole: a pull can have
        // landed newer snapshot keys beside an array this device still held, and the two belong together
        if (Array.isArray(legacy) && legacy.length > 0) {
            const entries = {};
            for (const snapshot of legacy.slice(-MAX_DETAIL_SNAPSHOTS)) {
                if (typeof snapshot?.t === 'number') entries[detailKey(snapshot.t)] = snapshot;
            }
            const written = await storage.putAll(STORE_NAME, entries);
            // A refused or partial write keeps the array, which is the only copy; a later load tries again
            if (written === Object.keys(entries).length) await storage.delete(legacyKey, STORE_NAME);
            if (this._generation !== generation) return [];
        }

        // Already split: gather this character's snapshot keys back into order
        const prefix = `${legacyKey}_`;
        const keys = (await storage.getAllKeys(STORE_NAME)).filter(
            (key) => typeof key === 'string' && key.startsWith(prefix)
        );

        // One transaction for the lot rather than a round trip per snapshot:
        // this is up to MAX_DETAIL_SNAPSHOTS item-level records and it runs on
        // the path that opens the networth panel.
        const records = await storage.getMany(keys, STORE_NAME);
        if (this._generation !== generation) return [];
        const snapshots = [];
        for (const key of keys) {
            const snapshot = records.get(key);
            if (snapshot && typeof snapshot.t === 'number') snapshots.push(snapshot);
        }
        snapshots.sort((a, b) => a.t - b.t);

        // A window that grew past its cap (an interrupted trim, an older build)
        // is brought back to size here rather than left to accumulate
        const overflow = snapshots.length - MAX_DETAIL_SNAPSHOTS;
        if (overflow > 0) {
            const dropped = snapshots.splice(0, overflow);
            await Promise.all(dropped.map((entry) => storage.delete(detailKey(entry.t), STORE_NAME)));
        }

        return snapshots;
    }

    /**
     * Read the exclusion list (retrying a failed read), wait for the chest calculator, reprice, and take the point
     * that was skipped. Dropped when the character or generation changed meanwhile, so nothing lands under the
     * wrong character. A price tick can reopen the calculator's gap, so a few passes are tried; after that the
     * hourly tick tries again.
     * @private
     */
    async _snapshotAfterInputs() {
        const generation = this._generation;
        const characterId = this.characterId;
        this._waitingGeneration = generation;
        try {
            for (let pass = 0; pass < 3; pass += 1) {
                await initExclusions();
                if (this._generation !== generation || this.characterId !== characterId) return;
                try {
                    await this.networthFeature?.waitForContainers?.();
                } catch (error) {
                    console.warn('[NetworthHistory] The chest calculator failed:', error);
                }
                if (this._generation !== generation || this.characterId !== characterId) return;
                if (dataManager.getCurrentCharacterId() !== characterId) return;
                await this.networthFeature?.recalculate?.();
                if (this._generation !== generation || this.characterId !== characterId) return;
                if (this.networthFeature?.currentData?.containersPending !== true) break;
            }
            await this.takeSnapshot(true);
        } catch (error) {
            console.warn('[NetworthHistory] Retrying a skipped reading failed:', error);
        } finally {
            if (this._waitingGeneration === generation) this._waitingGeneration = null;
        }
    }

    /**
     * Take a snapshot of the current networth data
     * @param {boolean} [retried] - Set by the retry after a skipped reading, so it cannot loop
     * @param {boolean} [hourly] - Set by the hourly timer, whose skips are counted
     */
    async takeSnapshot(retried = false, hourly = false) {
        if (!connectionState.isConnected()) return;
        if (!this.networthFeature?.currentData) return;
        if (!this.characterId) return;
        // Nothing below can be stored, and an item-level snapshot of a whole
        // inventory is not cheap to build for a write that will be refused
        if (storage.isQuotaExceeded()) return;

        const data = this.networthFeature.currentData;
        // A calculation that had no market or game data to price with: a zero
        // here would draw a cliff on the chart and a day's loss of everything
        // on the calendar, and the next reading would book it all back as gain
        if (data.unavailable) return;
        // Priced before the game's value map arrived: listings far outside their tradable range were taken at face
        // value, and the point can come out thousands of times too high. Never forced, unlike unpriced chests, which
        // only read low. The map's arrival reprices by itself, and the next hourly reading takes the point
        if (data.marketValuesMissing) return;
        // Priced while the exclusion list was still unread: excluded items are counted, so the point would be
        // inflated. Priced while the chest calculator was rebuilding: held chests are 0, and a setting-change
        // marker measured from that would be wrong for good. Wait, reprice, and take the point then. A list
        // whose read was attempted and failed is not waited on: recording as before beats a silent gap.
        // The chests are not waited on for ever: after two hourly readings in a row skipped for them alone, the next
        // is recorded as it is. A marker leaves a box at 0 out of its step and calls the step a floor.
        // Counted here, before any wait, so a wait that never ends cannot stop the count
        const exclusionsPending = data.exclusionsStatus === 'pending';
        const chestsOnly = !exclusionsPending && data.containersPending === true;
        // Only an hourly reading forces: the retry it started must not record within the same hour
        const forced = hourly && this._containerSkips >= MAX_CONTAINER_SKIPS;
        if (exclusionsPending || (chestsOnly && !forced)) {
            if (hourly && chestsOnly) this._containerSkips += 1;
            if (!retried && this._waitingGeneration !== this._generation) await this._snapshotAfterInputs();
            return;
        }

        const snapshot = {
            t: Date.now(),
            total: Math.round(data.totalNetworth + (data.excluded?.total ?? 0)),
            nonExcluded: Math.round(data.totalNetworth),
            // The coins that count towards net worth, not the balance on hand:
            // coin is an excludable item, every other field here is
            // post-exclusion, and the chart draws Inventory as `inventory -
            // gold`
            gold: Math.round(data.countedCoins ?? data.coins),
            inventory: Math.round(data.currentAssets.inventory.value),
            equipment: Math.round(data.currentAssets.equipped.value),
            listings: Math.round(data.currentAssets.listings.value),
            house: Math.round(data.fixedAssets.houses.totalCost),
            abilities: Math.round(data.fixedAssets.abilities.totalCost + data.fixedAssets.abilityBooks.totalCost),
        };

        // Written only when the calculator actually costed the shrines. A zero
        // would be a claim — "this account has no shrines" — and the snapshots
        // taken before the calculator knew about shrines cannot make it. The
        // chart draws a missing field as a gap, which is the honest reading.
        // `known: false` is the calculator's "buff map not hydrated yet" answer, whose totalCost is a placeholder 0.
        const shrineCost = data.fixedAssets.guildShrines?.totalCost;
        if (Number.isFinite(shrineCost) && data.fixedAssets.guildShrines.known !== false) {
            snapshot.guildShrines = Math.round(shrineCost);
        }

        // The market tax `total` would owe if sold, for the forecast's after-tax series. Written only when the
        // calculator reported it (a point without it is rebased, not read as untaxed); an Iron Cow cannot sell,
        // so it owes none.
        if (Number.isFinite(data.marketTax)) snapshot.tax = this._isIronCow() ? 0 : Math.round(data.marketTax);

        if (this._markerStateUnread) {
            const asked = this._generation;
            const state = await this._loadMarkerState(this.characterId);
            if (this._generation !== asked) return;
            this.markerState = state;
            // A point taken now would carry a setting change's step unmarked: pass over one reading for it,
            // and no more, so a read that never works does not stop the history
            if (this._markerStateUnread && !this._markerStateSkipped) {
                this._markerStateSkipped = true;
                return;
            }
        }
        const marker = this._markerFor(snapshot, data);
        if (marker) snapshot.marker = marker;

        this.pushSnapshot(snapshot);
        this._containerSkips = 0;
        this.history = pruneHistory(this.history);

        // Take item-level detail snapshot for 24h breakdown, which persists
        // itself — only the new snapshot is written, not the whole window
        this.takeDetailSnapshot(data);

        // Persist — queued, not awaited. The debounced set's promise resolves
        // only when its 3-second timer fires, so awaiting two in series was six
        // seconds of waiting for timers that exist to postpone the write. This
        // runs hourly and at startup; nothing downstream needs the write landed.
        // Only the current month's record is written; the rest have not moved.
        // Compaction and thinning can still take points out of an older month —
        // the store's per-chunk entry count catches that despite the hint.
        const stateToPersist = this._markerStateToPersist;
        const characterId = this.characterId;
        const generation = this._generation;
        seriesStore.save(this.characterId, this.history, {
            changedChunks: pointChunkId(snapshot),
            // The remembered settings follow the point to disk. Written earlier, a failed save would leave the
            // state saying a change was marked when no stored point carries it; written later, never, a
            // retry marks it again (and the in-memory marker blocks a second one meanwhile)
            onLanded: (landed) => {
                if (landed !== true || !stateToPersist) return;
                if (this._generation !== generation || this.characterId !== characterId) return;
                Promise.resolve(storage.set(`${MARKER_STATE_PREFIX}_${characterId}`, stateToPersist, STORE_NAME)).catch(
                    () => {}
                );
            },
        });

        // The item map of this reading, from the breakdown just calculated. Local to this device, written
        // after the history point is on its way, and never throws
        networthMovers.record({ characterId: this.characterId, snapshot, data });

        // How far prices alone moved the total since the reading before, folded into today. Its own records, local to
        // this device; not awaited, and never throws
        recordRepriced({ characterId: this.characterId, snapshot, data, history: this.history });

        if (!this._hasReading) {
            this._hasReading = true;
            // One taken while loading is announced with the load
            if (this._readyFor !== null) this._announceUpdate();
        }

        // The seal scroll repair was waiting for the device's first reading under the widening: this one
        if (this._sealRepairWaiting) {
            const own = networthMovers.last;
            if (own && own.t === snapshot.t && own.cid === characterId) {
                this._sealRepairWaiting = false;
                await this._repairSealWidening(generation, characterId, own);
            }
        }
    }

    /**
     * Take in the detail snapshots a sync pull wrote for this character. The keys are live-safe, so the pull
     * lands under the running page; this is what makes the 24h diff and the gold-sources window see them.
     * Deduped by timestamp, kept sorted and held to the same window as a snapshot taken here. Read after an
     * await, so the character is checked again before anything is merged.
     * @param {Record<string, Array<string>>} written - The pull's keys, by store
     * @returns {Promise<void>}
     */
    async _adoptPulledDetails(written) {
        const characterId = this.characterId;
        const keys = written?.[STORE_NAME];
        if (!characterId || !Array.isArray(keys)) return;
        const prefix = `${DETAIL_PREFIX}_${characterId}_`;
        const mine = keys.filter((key) => typeof key === 'string' && key.startsWith(prefix));
        if (mine.length === 0) return;
        const generation = this._generation;
        let records;
        try {
            records = await storage.getMany(mine, STORE_NAME);
        } catch (error) {
            console.error('[NetworthHistory] Reading pulled detail snapshots failed:', error);
            return;
        }
        if (this._generation !== generation || this.characterId !== characterId) return;
        const have = new Set(this.detailHistory.map((snapshot) => snapshot.t));
        const added = [];
        for (const key of mine) {
            const snapshot = records.get(key);
            if (snapshot && typeof snapshot.t === 'number' && !have.has(snapshot.t)) {
                have.add(snapshot.t);
                added.push(snapshot);
            }
        }
        if (added.length === 0) return;
        this.detailHistory = [...this.detailHistory, ...added].sort((a, b) => a.t - b.t);
        if (this.detailHistory.length > MAX_DETAIL_SNAPSHOTS) {
            const dropped = this.detailHistory.splice(0, this.detailHistory.length - MAX_DETAIL_SNAPSHOTS);
            for (const old of dropped) {
                storage.delete(this._detailKey(old.t), STORE_NAME);
            }
        }
    }

    /**
     * Take in the points a sync pull brought for this character, which the store has already adopted.
     * Merged into the array as it stands now, never swapped for a re-read one, so a point recorded since
     * the pull started is kept.
     * @param {string} charId - Whose points
     * @param {Array<Object>} points - Points the store did not hold
     * @param {Array<Object>} [removed] - Points a deletion the pull brought took out
     */
    _adoptPulled(charId, points, removed = []) {
        if (charId !== this.characterId) return;
        const gone = new Set(removed.map((point) => point?.t));
        // Taken after the removals: a pull that replaces a point (a marker carried onto it, a merged marker)
        // brings the new object at a timestamp it also removes, and that replacement has to be accepted
        const have = new Set(this.history.filter((point) => !gone.has(point.t)).map((point) => point.t));
        const added = points.filter((point) => point && typeof point.t === 'number' && !have.has(point.t));
        if (added.length === 0 && gone.size === 0) return;
        this.history = pruneHistory(
            [...this.history.filter((point) => !gone.has(point.t)), ...added].sort((a, b) => a.t - b.t)
        );
    }

    /**
     * Append a snapshot and compact consecutive identical readings.
     * If 3+ consecutive entries share the same total (and the same composition figures and tax, where both
     * carry them), keep only the first and last.
     * @param {Object} snapshot - Snapshot object with t, total, and breakdown fields
     */
    pushSnapshot(snapshot) {
        this.history.push(snapshot);

        if (this.history.length < 3) return;

        // Count consecutive same-total entries from the end
        const currentTotal = snapshot.total;
        let runStart = this.history.length - 1;
        // Same total and, when both readings are stamped, same tax: coins swapped for tradable items leave the
        // gross flat while the after-tax figure moves, and the forecast reads those daily changes
        const sameAsCurrent = (point) =>
            point.total === currentTotal &&
            !COMPOSITION_FIELDS.some(
                (field) =>
                    Number.isFinite(point[field]) &&
                    Number.isFinite(snapshot[field]) &&
                    point[field] !== snapshot[field]
            );
        while (runStart > 0 && sameAsCurrent(this.history[runStart - 1])) {
            runStart--;
        }

        const runLength = this.history.length - runStart;
        // If run is 3+, remove all middle entries (keep first and last of run)
        if (runLength >= 3) {
            // A point carrying a setting-change marker is the only record of it, so it stays
            const middle = this.history.slice(runStart + 1, runStart + runLength - 1);
            const kept = middle.filter((point) => point.marker);
            this.history.splice(runStart + 1, runLength - 2, ...kept);
        }
    }

    /**
     * Take an item-level detail snapshot for 24h breakdown diffs.
     * Stores inventory + equipped items keyed by "itemHrid:enhancementLevel".
     * Rolling window of MAX_DETAIL_SNAPSHOTS entries.
     * @param {Object} data - Current networthData from calculateNetworth()
     */
    takeDetailSnapshot(data) {
        const items = {};
        const addItem = (key, count, value) => {
            if (items[key]) {
                items[key].count += count;
                items[key].value += value;
            } else {
                items[key] = { count, value };
            }
        };

        // Gold
        const coins = Math.round(data.countedCoins ?? data.coins);
        items['/items/coin:0'] = { count: coins, value: coins };

        // Inventory items
        for (const item of data.currentAssets.inventory.breakdown) {
            // Gold already owns the coin entry above, where countedCoins
            // preserves the calculator's post-exclusion balance.
            if (!item.itemHrid || item.itemHrid === '/items/coin') continue;
            const key = `${item.itemHrid}:${item.enhancementLevel || 0}`;
            addItem(key, item.count || 0, Math.round(item.value || 0));
        }

        // Equipped items
        for (const item of data.currentAssets.equipped.breakdown) {
            if (!item.itemHrid) continue;
            const key = `${item.itemHrid}:${item.enhancementLevel || 0}`;
            addItem(key, 1, Math.round(item.value || 0));
        }

        // Houses (fixed assets)
        for (const room of data.fixedAssets.houses.breakdown) {
            items[`house:${room.hrid}`] = { count: room.level, value: Math.round(room.cost) };
        }

        // Abilities (fixed assets)
        for (const ability of data.fixedAssets.abilities.breakdown) {
            items[`ability:${ability.hrid}`] = { count: 1, value: Math.round(ability.cost) };
        }

        // Ability books (fixed assets)
        for (const book of data.fixedAssets.abilityBooks.breakdown) {
            if (!book.itemHrid) continue;
            addItem(`abilitybook:${book.itemHrid}`, book.count || 1, Math.round(book.value || 0));
        }

        // Market listings
        for (const listing of data.currentAssets.listings.breakdown) {
            if (!listing.itemHrid) continue;
            const dir = listing.isSell ? 'sell' : 'buy';
            const key = `listing:${dir}:${listing.itemHrid}:${listing.enhancementLevel || 0}`;
            if (items[key]) {
                items[key].value += Math.round(listing.value);
                items[key].count += 1;
            } else {
                items[key] = { count: 1, value: Math.round(listing.value) };
            }
        }

        const snapshot = { t: Date.now(), items };
        this.detailHistory.push(snapshot);

        // Trim to rolling window, taking the dropped snapshots' keys with it
        if (this.detailHistory.length > MAX_DETAIL_SNAPSHOTS) {
            const dropped = this.detailHistory.splice(0, this.detailHistory.length - MAX_DETAIL_SNAPSHOTS);
            for (const old of dropped) {
                storage.delete(this._detailKey(old.t), STORE_NAME);
            }
        }

        storage.set(this._detailKey(snapshot.t), snapshot, STORE_NAME);
    }

    /**
     * Get the detail snapshot closest to the target timestamp.
     * Used to find the ~24h ago snapshot for diffing.
     * @param {number} targetTs - Target timestamp to find closest snapshot to
     * @returns {Object|null} Detail snapshot { t, items } or null if none available
     */
    getDetailSnapshot(targetTs) {
        if (this.detailHistory.length === 0) return null;

        let closest = this.detailHistory[0];
        let closestDiff = Math.abs(closest.t - targetTs);

        for (let i = 1; i < this.detailHistory.length; i++) {
            const diff = Math.abs(this.detailHistory[i].t - targetTs);
            if (diff < closestDiff) {
                closest = this.detailHistory[i];
                closestDiff = diff;
            }
        }

        return this._withoutHouseSpike(closest);
    }

    /**
     * A detail snapshot with the rooms at the values of the last good one before it, where {@link withoutHouseSpikes}
     * corrects the reading it was taken with. With no such snapshot it holds no rooms, which its reader takes for one
     * that did not track them.
     * @param {Object} snapshot - One of `detailHistory`
     * @returns {Object} The same snapshot when its reading is not corrected
     * @private
     */
    _withoutHouseSpike(snapshot) {
        const shown = withoutHouseSpikes(this.history);
        if (shown === this.history) return snapshot;
        const spiked = (detail) =>
            shown.some((point, i) => point !== this.history[i] && Math.abs(point.t - detail.t) <= DETAIL_MATCH_MS);
        if (!spiked(snapshot)) return snapshot;
        const good = this.detailHistory.filter((detail) => detail.t < snapshot.t && !spiked(detail)).pop();
        const items = {};
        for (const [key, entry] of Object.entries(snapshot.items)) {
            if (!key.startsWith('house:')) items[key] = entry;
            else if (good?.items[key]) items[key] = good.items[key];
        }
        return { ...snapshot, items };
    }

    /**
     * The history as every reader shows it: the stored points with a house valued far too high for some hours put back
     * (see {@link withoutHouseSpikes}), and without the ones no balance can explain (see {@link withoutSpikes}). Both
     * stay in storage as they were recorded.
     * @returns {Array} Array of snapshot objects
     */
    getHistory() {
        return withoutSpikes(withoutHouseSpikes(this.history));
    }

    /**
     * The history for a reader that sets it against records kept beside it (what prices did each day, the detail
     * window), which hold a house as it was valued at the time.
     * @returns {Array} The readings of {@link getHistory}, a house valued far too high for some hours as it was recorded
     */
    recordedHistory() {
        return withoutSpikes(this.history);
    }

    /** @returns {number} How many stored readings {@link getHistory} leaves out */
    hiddenReadings() {
        return this.history.length - this.getHistory().length;
    }

    /**
     * The whole rolling window of item-level detail snapshots, oldest first, as recorded: it goes with
     * {@link recordedHistory}.
     *
     * Read-only — a copy, not the live array — because the only caller outside
     * this class wants to difference the two ends of the window and has no
     * business holding the array this class trims in place. About a day of
     * hourly snapshots, or fewer when the tab has not been open that long.
     *
     * @returns {Array<{t: number, items: Object}>} Snapshots, oldest first
     */
    detailWindow() {
        return [...this.detailHistory].sort((a, b) => a.t - b.t);
    }

    /**
     * The recent slice of the history, for a trend rather than the whole record.
     *
     * A read rather than exposing `history` itself: a caller outside this
     * module wants the last `hours` of points, not this class's storage shape,
     * and reaching into `.history` directly would tie it to both. `history` is
     * only ever the current character's — it is loaded fresh in `initialize`
     * keyed by `characterId` and cleared in `disable` — so a character switch
     * cannot leave a discontinuity in the middle of what this returns.
     *
     * @param {number} hours - How far back to look
     * @returns {Array<Object>} Snapshots within the window, oldest first
     */
    recentSeries(hours) {
        if (!(hours > 0)) return [];
        const cutoff = Date.now() - hours * 60 * 60 * 1000;
        // A trend reads play and the market, so the steps setting changes caused are taken out of it
        return this.getGrowthHistory().filter((point) => point.t >= cutoff);
    }

    /**
     * The history with the steps setting changes caused taken out, for figures that describe growth. The
     * recorded points are untouched; this is the same array when no marker carries a step.
     * @returns {Array<Object>} Points, oldest first
     */
    getGrowthHistory() {
        return withoutSteps(this.getHistory());
    }

    /**
     * The growth series on the level net worth is at now, for a forecast reading percentage changes.
     * @returns {Array<Object>} Points, oldest first
     */
    getForecastHistory() {
        return this.getForecastSeries().points;
    }

    /**
     * The forecast's series after market tax, with how it was read. See {@link afterTaxSeries}.
     * @returns {{points: Array<Object>, basis: 'after-tax'|'gross', legacyScaled: boolean}} The series
     */
    getForecastSeries() {
        const history = this.getHistory();
        const series = afterTaxSeries(history, rebasedWithoutSteps(history), this._liveTaxShare(), this._isIronCow());
        return {
            ...series,
            points: levelAcrossPriceSources(history, series.points),
            ironCow: this._isIronCow(),
        };
    }

    /**
     * The tax share of the reading on screen, for a series with no stamped point yet.
     * @returns {number|null} 0..1, or null when there is no usable reading
     * @private
     */
    _liveTaxShare() {
        const data = this.networthFeature?.currentData;
        if (!data || data.unavailable || !Number.isFinite(data.marketTax)) return null;
        const total = data.totalNetworth + (data.excluded?.total ?? 0);
        if (!(total > 0)) return null;
        return this._isIronCow() ? 0 : Math.min(1, Math.max(0, data.marketTax / total));
    }

    /**
     * Delete a snapshot by timestamp and persist the change to storage.
     * @param {number} timestamp - The `t` value of the snapshot to remove
     */
    async deleteSnapshot(timestamp) {
        const idx = this.history.findIndex((s) => s.t === timestamp);
        if (idx === -1) return;
        const [removed] = this.history.splice(idx, 1);
        const successor = this.history[idx];
        if (removed.marker) this._carryMarker(removed, idx);
        // Named: the first or last point going looks like the window sliding, which leaves no deletion behind.
        // So is the next point as it was, when the marker moved onto it: the two copies are two entries
        const deleted = successor && this.history[idx] !== successor ? [removed, successor] : [removed];
        await seriesStore.save(this.characterId, this.history, { deleted });
    }

    /**
     * A deleted point's marker moves to the next surviving point, merged with any marker there, so the step it
     * recorded is still left out of growth. With no later point there is nowhere to carry it: the settings this
     * device remembers go back to what they were before the change, so the next reading marks it again (without
     * an item map for the reading before it, so as a step that could not be separated) and the stats row says
     * "not yet marked" until then.
     * @param {Object} removed - The point just taken out
     * @param {number} idx - Where it was
     * @private
     */
    _carryMarker(removed, idx) {
        const next = this.history[idx];
        if (next) {
            // A change already on the next point (marked by another device) counts once
            const toCarry = withoutChangesHeldBy(removed.marker, next.marker);
            if (toCarry) this.history[idx] = { ...next, marker: mergeMarkers(toCarry, next.marker) };
            return;
        }
        if (networthMovers.last?.t === removed.t) networthMovers.last = null;
        if (!this.markerState) return;
        const settings = { ...this.markerState.settings };
        for (const change of removed.marker.changes || []) settings[change.id] = change.from;
        this.markerState = { t: this.history[this.history.length - 1]?.t ?? 0, settings };
        Promise.resolve(storage.set(`${MARKER_STATE_PREFIX}_${this.characterId}`, this.markerState, STORE_NAME)).catch(
            () => {}
        );
    }

    /**
     * Cleanup when disabled
     */
    disable() {
        this.timerRegistry.clearAll();
        this._containerSkips = 0;
        // Anything still resuming from an old `initialize()` — a load, a detail
        // read, a first snapshot — belongs to the character being left and must
        // not touch what follows
        this._generation += 1;
        // The records in memory belong to the character being left; serving them
        // to the next one would be wrong, and writing them back under its keys
        // would be worse
        seriesStore.forget();
        this.history = [];
        this.detailHistory = [];
        networthMovers.reset();
        this.markerState = null;
        this._markerStateUnread = false;
        this._markerStateSkipped = false;
        this._sealRepairWaiting = false;
        this._readyFor = null;
        this._hasReading = false;
        this.characterId = null;
        this.networthFeature = null;
    }
}

const networthHistory = new NetworthHistory();
onSyncPullApplied((written) => networthHistory._adoptPulledDetails(written));
seriesStore.onRefreshed?.((charId, points, removed) => networthHistory._adoptPulled(charId, points, removed));

export default networthHistory;
