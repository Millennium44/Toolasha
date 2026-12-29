/**
 * Chest openings, recorded per day.
 *
 * ## Why the treasure tracker's ledger cannot answer this
 *
 * `utils/chest-tally.js` already folds every `loot_opened` message into a
 * ledger, and the treasure tracker already persists it — but that ledger is a
 * LIFETIME aggregate per chest with no timestamps in it at all. It can say that
 * four hundred purple chests have paid out a hundred and twelve rares; it
 * cannot say that eleven of them were opened last Tuesday. The gold attribution
 * is a per-day table, so a lifetime total is not a thing it can spend.
 *
 * So this records the same messages a second time, day by day. The duplication
 * is deliberate: adding timestamps to the tally would change a store that a
 * whole panel already reads and syncs, for a consumer that needs a different
 * shape anyway.
 *
 * ## What a day's openings are worth
 *
 * The fork prices an unopened chest at its *expected* value — that is what
 * `expected-value-calculator.js` is for, and it is what the chest contributes
 * to net worth while it sits in the inventory. So opening one is, in net worth
 * terms, an exchange of one expectation for one realisation, and the difference
 * between them is the only thing that moved:
 *
 *     what came out (at market) − how many were opened × the chest's own price
 *
 * That figure is realised luck against expectation, plus whatever the two
 * valuations drift by. It is small when the chests pay what they owe and large
 * when they do not, and either way it is a slice of the residual that opening
 * chests creates and nothing else was recording.
 *
 * ## Scrolls are not chests
 *
 * A scroll (the `seal_of_*` items) arrives as the same `loot_opened` message a
 * chest does, but pays a timed buff and no items — see `isScrollItem` in
 * `treasure-tracker.js`. Folding one in here would record "nothing came out,
 * minus the scroll's own price" as a chest-opening loss, which is a real cost
 * but not this row's. It is left out, and lands in the unattributed residual
 * instead of misnaming it.
 *
 * ## Who it records for
 *
 * The listener is this module's own rather than a hook into `treasure-tracker.js`, and two features rely on the
 * rows: gold source attribution, and the treasure tracker, which needs to know how many chests were opened since a
 * drop table changed. So an opening is recorded while either `networth_goldSources` or `treasureTracker` is on,
 * checked at the moment of the opening. Each starts the recorder for itself (the tracker as it starts, net worth
 * after its first calculation), and the listener is dropped only when both have let go.
 *
 * ## Storage
 *
 * One record per calendar month in the `networthHistory` store, exactly as
 * `production-income-recorder.js` does it and for the same reasons.
 */

import storage from '../../core/storage.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import treasureTracker, { isScrollItem } from '../inventory/treasure-tracker.js';
import { createChunkedHistory, timeChunkId } from '../../utils/chunked-history.js';
import { localDayId, dayStart } from './gold-sources.js';
import { registerDayRowRetention, pruneDayRows, foldPulledDays } from './day-row-retention.js';

const STORE_NAME = 'networthHistory';
const RECORD_PREFIX = 'chestOpenRec';

/** Beyond this, a day's row is dropped — the panel's longest window is 30 days */
const RETENTION_DAYS = 400;

/*
 * The same window, told to sync: without it a day this recorder pruned stayed in the gist and every pull
 * wrote it back (see day-row-retention.js).
 */
registerDayRowRetention({
    store: STORE_NAME,
    recordPrefix: RECORD_PREFIX,
    days: RETENTION_DAYS,
    granularity: 'month',
});

/**
 * Which chunk a day row belongs to.
 * @param {Object} row - A day row
 * @returns {string} Chunk id
 */
const rowChunkId = (row) => timeChunkId(dayStart(row?.d), 'month');

/**
 * A day's chest openings.
 *
 * @typedef {Object} ChestOpeningDay
 * @property {string} d - Local day id, `YYYY-MM-DD`
 * @property {Object<string, {count: number, gained: Object<string, number>}>} openings -
 *   Keyed by chest hrid: how many were opened, and everything that came out
 */

/**
 * Fold one opening into a day's row, in place.
 *
 * Separate from the class and pure in everything but the row it is handed, so
 * the arithmetic that decides what a day of chest opening looked like can be
 * tested without a socket behind it.
 *
 * @param {ChestOpeningDay} row - The day's row, mutated
 * @param {string} chestHrid - What was opened
 * @param {number} count - How many
 * @param {Array<{itemHrid: string, count: number}>} gainedItems - What came out
 * @returns {ChestOpeningDay} The same row
 */
export function foldOpening(row, chestHrid, count, gainedItems) {
    if (!row) return row;
    if (!chestHrid || !(count > 0)) return row;

    if (!row.openings) row.openings = {};
    const entry = row.openings[chestHrid] || { count: 0, gained: {} };
    entry.count += count;

    for (const item of gainedItems || []) {
        if (!item?.itemHrid) continue;
        const gained = Number(item.count) || 0;
        if (gained === 0) continue;
        entry.gained[item.itemHrid] = (entry.gained[item.itemHrid] || 0) + gained;
    }

    row.openings[chestHrid] = entry;
    return row;
}

/**
 * Two copies of one day's row, as the one row the day has.
 *
 * A day's row is rewritten as chests are opened, and a sync brings two
 * versions of it together — the one a device pushed and the one another device
 * pulled and kept opening into. Kept side by side, the attribution summed both
 * and the day's chests counted twice.
 *
 * Per chest, the copy that opened more is taken whole, so a chest's count and
 * what came out of it always come from the same recording. The rows carry no
 * device id, so an extended copy cannot be told from one recorded separately on
 * another device: the larger is exact for the first, which is how a synced day
 * diverges, and can only undercount the second — never count an opening twice.
 * A tie keeps the first copy's entry, which in a fold is this device's.
 *
 * @param {ChestOpeningDay} a - One copy (this device's, in a fold)
 * @param {ChestOpeningDay} b - The other
 * @returns {ChestOpeningDay} The merged row
 */
export function mergeChestOpeningDays(a, b) {
    if (!a) return b;
    if (!b) return a;
    const openings = {};
    let fromA = 0;
    let fromB = 0;
    const chests = new Set([...Object.keys(a.openings || {}), ...Object.keys(b.openings || {})]);
    for (const chest of chests) {
        const left = a.openings?.[chest];
        const right = b.openings?.[chest];
        const takeB = !left || (right && Number(right.count) > Number(left.count));
        openings[chest] = takeB ? right : left;
        if (takeB) fromB += 1;
        else fromA += 1;
    }
    if (fromB === 0) return a;
    if (fromA === 0) return b;
    return { ...a, openings };
}

class ChestOpeningRecorder {
    constructor() {
        this._store = createChunkedHistory({
            storeName: STORE_NAME,
            prefix: RECORD_PREFIX,
            // Never written by any build — this recorder was chunked from its
            // first line — but the store reads and deletes it on every load, so
            // it has to be a key of this recorder's own and not a shared one
            legacyKey: (charId) => `chestOpenings_${charId}`,
            groupOf: rowChunkId,
            compare: (a, b) => String(a?.d || '').localeCompare(String(b?.d || '')),
            // One row per day, rewritten as chests are opened: two copies of a
            // day are two versions of one row, not two rows
            identityOf: (row) => row?.d,
            mergeCopies: mergeChestOpeningDays,
            // The recorder's own pruning, applied to a folded chunk so a sync cannot hand back a pruned day
            pruneIncoming: pruneDayRows(RETENTION_DAYS),
            // Rows are folded by the day merge wherever two copies meet, and every write goes through the folding
            // chunk write, so a pull lands under the running page
            liveSafe: true,
            label: 'ChestOpenings',
        });
        this._store.onRefreshed?.((charId, rows, removed) => this._adoptPulled(charId, rows, removed));

        /** The rows as they stand, which is the truth between debounced writes */
        this._rows = [];
        /** Months whose rows moved since the last save */
        this._touchedChunks = new Set();
        /** Whose rows those are */
        this._charId = null;
        /** The read in flight, so concurrent recordings wait on one of them */
        this._loading = null;
        /** Bumped on every character change; rows read under an old one are not ours */
        this._generation = 0;
        this._handlers = null;
        /** The features that have started the recorder and not yet stopped it */
        this._owners = new Set();
        this.isActive = false;
    }

    /**
     * Take in the days a sync pull brought for this character, which the store has already adopted. Folded
     * into the rows as they stand now, so a fall recorded since the pull started is kept.
     * @param {string} charId - Whose rows
     * @param {Array<Object>} rows - Days the store did not hold, or held an older copy of
     * @param {Array<Object>} [removed] - Days a deletion the pull brought took out
     */
    _adoptPulled(charId, rows, removed = []) {
        // A load in flight reads the pulled rows itself
        if (charId !== this._charId || this._loading) return;
        const next = foldPulledDays(this._rows, rows, removed, mergeChestOpeningDays);
        if (!next) return;
        this._rows = next;
        treasureTracker?.openingRecordPulled?.();
    }

    /** @returns {string|null} Whose record, or null before login */
    _currentCharId() {
        return dataManager.getCurrentCharacterId?.() || null;
    }

    /**
     * Start recording.
     * @param {string} [owner] - The feature asking: `networth` or `tracker`
     * @returns {Promise<void>}
     */
    async initialize(owner = 'networth') {
        this._owners.add(owner);
        if (this.isActive) return;

        this._handlers = {
            lootOpened: (data, context) => this._onLootOpened(data, context),
            characterSwitching: () => this._forget(),
        };

        webSocketHook.on('loot_opened', this._handlers.lootOpened);
        dataManager.on?.('character_switching', this._handlers.characterSwitching);

        this.isActive = true;
        await this.load();
    }

    /**
     * One feature no longer needs the record; the listeners go when none does.
     * @param {string} [owner] - As given to `initialize`
     */
    cleanup(owner = 'networth') {
        this._owners.delete(owner);
        if (this._owners.size > 0 || !this._handlers) return;
        webSocketHook.off('loot_opened', this._handlers.lootOpened);
        dataManager.off?.('character_switching', this._handlers.characterSwitching);
        this._handlers = null;
        this.isActive = false;
    }

    /** Forget the departing character's rows, so they are never written under the arriving one's key. */
    _forget() {
        this._generation += 1;
        this._rows = [];
        this._touchedChunks.clear();
        this._charId = null;
        this._loading = null;
        this._store.forget();
    }

    /**
     * Every recorded day, oldest first.
     *
     * A save hands the chunked store the whole list as the truth, so every write
     * goes through this first and concurrent callers share the one read.
     *
     * @returns {Promise<Array<ChestOpeningDay>>} The rows
     */
    async load() {
        const charId = this._currentCharId();
        if (!charId) return [];
        // Read-only consumers can run while the switch listener is inactive.
        if (this._charId !== null && this._charId !== charId) this._forget();
        if (this._charId === charId && !this._loading) return [...this._rows];

        const generation = this._generation;

        if (!this._loading) {
            this._charId = charId;
            this._loading = (async () => {
                const rows = await this._store.load(charId);
                if (this._generation !== generation) return;
                if (this._currentCharId() !== charId) {
                    // This read still owns the cache, but its character left.
                    // A later return must reload rather than treat [] as loaded.
                    this._forget();
                    return;
                }
                this._rows = rows;
            })();
        }

        try {
            await this._loading;
        } finally {
            if (this._generation === generation) this._loading = null;
        }
        return this._generation === generation && this._currentCharId() === charId ? [...this._rows] : [];
    }

    /**
     * The row for a day, created if the day is new.
     * @param {string} day - Local day id
     * @returns {ChestOpeningDay} The live row
     */
    _rowFor(day) {
        let row = this._rows.find((entry) => entry.d === day);
        if (!row) {
            row = { d: day, openings: {} };
            this._rows.push(row);
        }
        this._touchedChunks.add(rowChunkId(row));
        return row;
    }

    /**
     * Drop rows past retention and queue the write.
     *
     * Not awaited: the write is debounced, and `flushAll()` on unload lands the
     * last one.
     */
    _save() {
        if (!this._charId) return;

        const floor = localDayId(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
        const kept = this._rows.filter((row) => row.d >= floor);
        if (kept.length !== this._rows.length) this._rows = kept;

        const changedChunks = this._touchedChunks;
        this._touchedChunks = new Set();
        this._store.save(this._charId, this._rows, { changedChunks });
    }

    /**
     * Record one `loot_opened` message.
     *
     * `_forget()` on `character_switching` stops the departing character's rows being
     * written under the arriving character's key, but it cannot help with a chest the
     * *departing* character opened whose message arrives after the switch: by then the
     * rows are the new character's, `_currentCharId()` names the new character, and the
     * opening is filed under them. Only the socket it came from tells the two apart.
     *
     * @param {Object} data - The message
     * @param {{socket?: Object}|null} [context] - Delivery context from the WebSocket hook
     * @returns {Promise<void>}
     */
    async _onLootOpened(data, context) {
        try {
            // Optional-call, like every other dataManager reach in this file: in the
            // split build Core is a separate bundle, and a permissive answer while it is
            // still loading is the same answer an unbound socket gives.
            if (dataManager.isFromActiveSocket?.(context) === false) return;
            if (!config.getSetting('networth_goldSources') && !config.getSetting('treasureTracker')) return;
            if (storage.isQuotaExceeded?.()) return;

            const chestHrid = data?.openedItem?.itemHrid;
            if (!chestHrid) return;
            // A scroll (`seal_of_*`) arrives as the same `loot_opened` message a chest
            // does, but pays a buff and no items — see `isScrollItem` for how the two
            // are told apart. Folding it in here would file a scroll's cost as a chest
            // loss; it is real, but not a chest, so it is left for the residual rather
            // than misnamed.
            if (isScrollItem(chestHrid)) return;
            const count = Number(data.openedItem.count) || 1;
            if (!(count > 0)) return;
            if (!this._currentCharId()) return;

            const generation = this._generation;
            await this.load();
            // The character switched while the rows were being read; this
            // opening belongs to whoever left
            if (this._generation !== generation) return;

            foldOpening(this._rowFor(localDayId(Date.now())), chestHrid, count, data.gainedItems);
            this._save();
        } catch (error) {
            console.error('[ChestOpenings] Recording an opening failed:', error);
        }
    }
}

const chestOpeningRecorder = new ChestOpeningRecorder();

// The tracker's expectations need the dates its ledger has none of. Handed over rather than imported by it, since
// this module imports the tracker
treasureTracker?.useOpeningRecord?.({
    load: () => chestOpeningRecorder.load(),
    fold: foldOpening,
    dayId: localDayId,
    start: async () => {
        try {
            await chestOpeningRecorder.initialize('tracker');
        } catch (error) {
            console.error('[ChestOpenings] Starting for the treasure tracker failed:', error);
        }
    },
    stop: () => chestOpeningRecorder.cleanup('tracker'),
});

export default chestOpeningRecorder;
