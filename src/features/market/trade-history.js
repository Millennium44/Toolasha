/**
 * Personal Trade History Module
 * Tracks your buy/sell prices for marketplace items
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { onSyncPullApplied, registerSyncMerge } from '../../utils/sync-merge-registry.js';
import config from '../../core/config.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import { otherBeltHrid } from '../../utils/talisman-belt-aliases.js';

/**
 * Two history maps folded into one, per item key and per side, with the newest
 * timestamp winning a clash.
 *
 * Per side rather than per item: a stored `{sell}` and an in-memory `{buy}` for
 * the same item are two halves of one record, not two versions of it.
 * @param {Object<string, {buy?: number, sell?: number}>} base - Typically as stored
 * @param {Object<string, {buy?: number, sell?: number}>} fresh - Typically in memory
 * @returns {Object<string, {buy?: number, sell?: number}>} Merged map
 */
export function mergeHistory(base, fresh) {
    const safe = (map) => (map && typeof map === 'object' && !Array.isArray(map) ? map : {});
    const has = (entry, side) => entry && Object.prototype.hasOwnProperty.call(entry, side);
    const timestamp = (entry, side) => {
        const value = Number(entry?.[`${side}At`]);
        return Number.isFinite(value) && value > 0 ? value : null;
    };
    const mergeEntry = (older, newer) => {
        const merged = { ...(older || {}), ...(newer || {}) };
        for (const side of ['buy', 'sell']) {
            const oldHas = has(older, side);
            const newHas = has(newer, side);
            if (!oldHas && !newHas) continue;

            const oldAt = timestamp(older, side);
            const newAt = timestamp(newer, side);
            // Timestamped data beats legacy data. When both sides are legacy,
            // preserve the historical incoming-wins behavior.
            const takeNew =
                newHas &&
                (!oldHas ||
                    (newAt !== null && oldAt === null) ||
                    (newAt !== null && oldAt !== null && newAt >= oldAt) ||
                    (newAt === null && oldAt === null));
            const chosen = takeNew ? newer : older;
            merged[side] = chosen[side];
            if (timestamp(chosen, side) !== null) merged[`${side}At`] = timestamp(chosen, side);
            else delete merged[`${side}At`];
        }
        return merged;
    };
    const merged = {};
    for (const [key, entry] of Object.entries(safe(base))) {
        if (entry && typeof entry === 'object') merged[key] = { ...entry };
    }
    for (const [key, entry] of Object.entries(safe(fresh))) {
        if (entry && typeof entry === 'object') merged[key] = mergeEntry(merged[key], entry);
    }
    return merged;
}

/*
 * Registered so a cross-device sync PULL combines this record instead of
 * overwriting it. Registration runs at import time, which is long before the
 * earliest pull (the staggered startup pull, 20s+ after load), so the registry
 * is complete by the time sync consults it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: 'settings',
    base: 'tradeHistory',
    // Held to the same cap the writer holds it to (see `pruneHistory`). An uncapped union handed back every
    // entry this device had pruned, from its own earlier upload in the gist: the gist grew past the cap for
    // good, and at the cap every exchange brought "news" that the next save pruned again
    merge: mergeCappedHistory,
    label: 'Personal trade prices',
    // A pull needs no reload: `saveHistory` folds inside its own write, and memory reads the stored prices back
    // when the pull is announced (`_adoptPulled`). A restore is a rollback and still latches
    livePullSafe: () => true,
});

/**
 * How long a burst of fills is allowed to gather before one save is made.
 *
 * A save is a read-merge-write over the whole map. Selling a stack into a dozen
 * listings used to be a dozen of those, back to back, each one re-reading and
 * re-writing every price ever recorded. They coalesce into one instead.
 */
const SAVE_COALESCE_MS = 1500;

/**
 * The most item/enhancement pairs the map will keep.
 *
 * It only ever grew, and a record written on every fill forever is one that
 * eventually costs more to read and merge than the oldest prices in it are worth.
 * Timestamped entries are ordered by their newest side; legacy entries are
 * treated as older than timestamped observations. Entries of the same age (every
 * legacy entry is one) are ordered by key, not by insertion: a merge appends the
 * other copy's keys, so insertion order kept a different set depending on which
 * copy was folded into which, and two devices at the cap would trade the
 * difference back and forth on every sync.
 */
const MAX_ENTRIES = 4000;

/**
 * Which fills have already been taken into the history, so a listing re-sent after a reload (collected or
 * cancelled) is not read as a new trade. Device-local (`toolasha_local_`): it is what this device recorded.
 */
const SEEN_KEY_BASE = 'toolasha_local_tradeSeenFills';

/** The most listings remembered, the longest-untouched dropped first */
const MAX_SEEN = 1000;

/**
 * Fold remembered fills, the larger filled quantity winning.
 *
 * Each entry is `[id, filledQuantity, historyKey, stampField, observedAt]`: the last three name the price it
 * stands for, so a mark is believed only where that price is in the history (see `markBacked`).
 * @param {Array<Array>} stored - Entries as stored
 * @param {Array<Array>} held - Entries in memory, the more recently touched
 * @returns {Array<Array>} At most `MAX_SEEN` entries, oldest first
 */
function mergeSeen(stored, held) {
    const merged = new Map((Array.isArray(stored) ? stored : []).map((entry) => [entry[0], entry]));
    for (const entry of held) {
        const before = merged.get(entry[0]);
        merged.delete(entry[0]);
        merged.set(entry[0], before && before[1] > entry[1] ? before : entry);
    }
    return [...merged.values()].slice(-MAX_SEEN);
}

/**
 * Whether the price a remembered fill stands for reached the history: that side is stamped no earlier than
 * the fill. A mark stored while its history write failed is not, so the fill is recorded again.
 * @param {Object} history - The history map
 * @param {Array} entry - A remembered fill
 * @returns {boolean}
 */
function markBacked(history, [, , key, stamp, observedAt]) {
    return (history[key]?.[stamp] || 0) >= observedAt;
}

/**
 * The map, trimmed to `MAX_ENTRIES` oldest-first.
 * @param {Object} history - The history map
 * @returns {Object} The same map, or a trimmed copy
 */
export function pruneHistory(history) {
    const keys = Object.keys(history || {});
    if (keys.length <= MAX_ENTRIES) return history;

    const newest = (entry) => Math.max(Number(entry?.buyAt) || 0, Number(entry?.sellAt) || 0);
    keys.sort((a, b) => newest(history[a]) - newest(history[b]) || (a < b ? -1 : a > b ? 1 : 0));

    const kept = {};
    for (const key of keys.slice(keys.length - MAX_ENTRIES)) kept[key] = history[key];
    return kept;
}

/**
 * {@link mergeHistory}, held to `MAX_ENTRIES` the way every save is: the fold a sync applies.
 *
 * The same rule as the writer's, so a fold of this device's map with its own earlier upload (which holds
 * entries this device has since pruned) gives back this device's map. The cap is a constant of the build,
 * not a device setting, so every device of one build cuts alike.
 * @param {Object} local - This device's map
 * @param {Object} incoming - The other copy
 * @returns {Object} The merged map, capped
 */
export function mergeCappedHistory(local, incoming) {
    return pruneHistory(mergeHistory(local, incoming));
}

/** Told when a sync pull's prices are in memory; see {@link TradeHistory#onAdopted} */
const adoptedListeners = new Set();

/**
 * TradeHistory class manages personal buy/sell price tracking
 */
class TradeHistory {
    constructor() {
        // Everything belonging to one character, replaced whole on a switch: a save still in flight keeps
        // the object it started with, so it cannot read or write the next character's
        this._state = this._freshState();
        this.isInitialized = false;
        this.isLoaded = false;
        this.marketUpdateHandler = null; // Store handler reference for cleanup
        this._saveChain = null;
        this._saveTimer = null;
        this.initPromise = null;
    }

    /**
     * @returns {Object} Empty per-character state: `history` is itemHrid:enhancementLevel -> { buy, sell };
     *   `seen` is listing id -> remembered fill, so an order re-sent with its fills unchanged (collected,
     *   canceled) is not a new trade, across reloads too (see SEEN_KEY_BASE)
     * @private
     */
    _freshState() {
        return { characterId: null, history: {}, seen: new Map(), seenDirty: false };
    }

    get characterId() {
        return this._state.characterId;
    }

    set characterId(value) {
        this._state.characterId = value;
    }

    get history() {
        return this._state.history;
    }

    set history(value) {
        this._state.history = value;
    }

    get _seenFills() {
        return this._state.seen;
    }

    set _seenFills(value) {
        this._state.seen = value;
    }

    get _seenDirty() {
        return this._state.seenDirty;
    }

    set _seenDirty(value) {
        this._state.seenDirty = value;
    }

    /**
     * Get character-specific storage key
     * @param {string} [characterId] - Defaults to the current state's
     * @returns {string} Storage key with character ID suffix
     */
    getStorageKey(characterId = this.characterId) {
        if (characterId) {
            return `tradeHistory_${characterId}`;
        }
        return 'tradeHistory'; // Fallback for no character ID
    }

    /**
     * The key of the current character's recorded fills
     * @param {string} [characterId] - Defaults to the current state's
     * @returns {string}
     */
    getSeenKey(characterId = this.characterId) {
        return characterId ? `${SEEN_KEY_BASE}_${characterId}` : SEEN_KEY_BASE;
    }

    /**
     * Setup setting listener for feature toggle
     */
    setupSettingListener() {
        config.onSettingChange('market_tradeHistory', (value) => {
            if (value) {
                this.initialize();
            } else {
                this.disable();
            }
        });

        // A character switch clears the settings cache and fans `character_switched`
        // out to this module's import-time listener *before* feature-registry
        // reloads settings, so the initialize() below reads no stored value and
        // getSetting() answers from SCHEMA_DEFAULTS — `true` for trade history.
        // A character who turned it off would silently start recording prices
        // again, and initialize()'s isInitialized short-circuit means the later
        // re-init corrects nothing; loadSettings() fires no per-key change
        // callback on a switch either (the previous map is empty). This
        // channel, which fires whenever settings finish loading, is the one
        // signal that reaches here, so the real value gets the last word.
        // Only downward: bringing the feature *up* is the registry's re-init.
        config.onSettingsLoaded(() => {
            if (!config.getSetting('market_tradeHistory')) {
                this.disable();
            }
        });
    }

    /**
     * Initialize trade history tracking.
     *
     * `isInitialized` is only set after the storage read, so a second call
     * landing in that window — the setting listener and a settings-loaded
     * re-check can both answer the same switch-on — shares the first one's
     * promise instead of registering a second `market_listings_updated`
     * handler.
     * @returns {Promise<void>}
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }
        if (this.initPromise) return this.initPromise;

        const pending = this._initialize();
        this.initPromise = pending;
        try {
            await pending;
        } finally {
            if (this.initPromise === pending) this.initPromise = null;
        }
    }

    /**
     * The body of `initialize()`.
     * @returns {Promise<void>}
     * @private
     */
    async _initialize() {
        if (!config.getSetting('market_tradeHistory')) {
            return;
        }

        // Get current character ID
        this.characterId = dataManager.getCurrentCharacterId();

        // Taken before the read, checked after it. `loadHistory()` guards its
        // own merge; this guards the registration.
        //
        // This module holds its own `character_switched` listener, so the
        // "dead until reload" shape does not apply — `handleCharacterSwitch()`
        // re-disables and re-initialises, which clears a leaked flag. What it
        // does NOT clear is a leaked listener: when the interrupted read lands
        // while `handleCharacterSwitch()` is itself parked on the
        // re-initialise, both calls register and `marketUpdateHandler` keeps
        // only the second handle, so the first `market_listings_updated`
        // listener can never be removed and every fill is recorded twice for
        // as long as the tab lives.
        const ticket = captureOwner(this);
        // Load existing history from storage
        await this.loadHistory();
        if (!stillOurs(ticket)) return;

        this.marketUpdateHandler = (data) => {
            this.handleMarketUpdate(data);
        };

        // Hook into data manager for market listing updates
        dataManager.on('market_listings_updated', this.marketUpdateHandler);

        this.isInitialized = true;
    }

    /**
     * Load trade history from storage.
     *
     * A read that could not be made is not an empty history: the key is probed
     * with a read that says whether it worked, and on failure the in-memory
     * map stands rather than being blanked and written back by the next fill.
     * What is stored is folded under what is in memory, so a price recorded
     * while a save was in flight is kept.
     */
    async loadHistory() {
        // Whose history this read is for, fixed before it. This module holds
        // its own `character_switched` listener, so it is not serialised by the
        // registry's switch chain: a second switch landing inside the read
        // leaves `handleCharacterSwitch()` having already blanked `history` and
        // pointed `characterId` at somebody else, and merging now folds the
        // departing character's reference prices into the arriving character's
        // map — which the next fill then writes into their `tradeHistory_<id>`,
        // where they stay.
        //
        // Capture and re-check the *live* current character, not `this.characterId`:
        // that field only moves in `initialize()`, which `handleCharacterSwitch()`
        // reaches after `await this._saveChain`, so during that gap it still names
        // the departing character. A read resuming there would compare equal to the
        // stale id and pass the guard; `getCurrentCharacterId()` moves the instant
        // the switch settles, so it catches the switch the lagging field misses.
        const owner = dataManager.getCurrentCharacterId();
        try {
            const probe = await storage.tryGet(this.getStorageKey(), 'settings');
            if (dataManager.getCurrentCharacterId() !== owner) return;

            if (probe === null) {
                console.warn('[TradeHistory] History could not be read; keeping the in-memory copy');
            } else {
                this.history = mergeHistory(probe.found ? probe.value : {}, this.history);
            }

            const seen = await storage.tryGet(this.getSeenKey(), 'settings');
            if (dataManager.getCurrentCharacterId() !== owner) return;
            if (seen?.found && Array.isArray(seen.value)) {
                const backed = seen.value.filter((entry) => markBacked(this.history, entry));
                this._seenFills = new Map(mergeSeen(backed, this._seenFills.values()).map((e) => [e[0], e]));
            }
        } catch (error) {
            console.error('[TradeHistory] Failed to load history:', error);
            // Keep whatever is in memory
        }
        // Left alone on the refused branch: the arriving character's own load
        // owns this flag, and setting it here would let a fill write before
        // their history had been read back
        this.isLoaded = true;
    }

    /**
     * Read back the prices a sync pull stored, folded under the ones in memory.
     * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
     * @returns {Promise<void>}
     * @private
     */
    async _adoptPulled(written) {
        if (!this.isLoaded || this.characterId !== dataManager.getCurrentCharacterId()) return;
        if (!(written?.settings || []).includes(this.getStorageKey())) return;
        await this.loadHistory();
        for (const callback of [...adoptedListeners]) callback();
    }

    /**
     * Call back each time the prices of a sync pull have been read into memory, for a display already on screen.
     * @param {() => void} callback - Called with nothing
     * @returns {() => void} Stops calling
     */
    onAdopted(callback) {
        adoptedListeners.add(callback);
        return () => adoptedListeners.delete(callback);
    }

    /**
     * Save trade history to storage.
     *
     * Read-merge-write, serialized: the stored map is re-read and folded under
     * the in-memory one before the write, so prices another tab recorded are
     * carried forward rather than overwritten. When the pre-write read cannot
     * be made the write is skipped — memory is kept and the next save retries —
     * because a blind overwrite from a possibly-empty copy is exactly the
     * accident this exists to prevent.
     *
     * @returns {Promise<boolean>} Whether a write landed
     */
    async saveHistory() {
        // Whose save this is, fixed now: the run may wait behind another past a character switch
        const state = this._state;
        const run = async () => {
            try {
                const storageKey = this.getStorageKey(state.characterId);
                const probe = await storage.tryGet(storageKey, 'settings');
                if (probe === null) {
                    console.warn('[TradeHistory] History not saved: storage could not be read first');
                    return false;
                }
                state.history = pruneHistory(mergeHistory(probe.found ? probe.value : {}, state.history));
                const seen = state.seenDirty ? [...state.seen.values()] : null;
                state.seenDirty = false;
                // Not `immediate`: a price recorded a heartbeat before the tab
                // closes is not worth flushing the store on every fill for
                // The write is debounced, and the probe above is only as fresh as the moment it ran: a sync pull
                // can store a copy in the seconds before this lands. The same fold runs again inside the
                // transaction that lands it, so that copy is merged rather than written over.
                const writes = [
                    storage.setJSON(storageKey, state.history, 'settings', false, {
                        fold: (stored, held) =>
                            stored && typeof stored === 'object' ? pruneHistory(mergeHistory(stored, held)) : held,
                    }),
                ];
                // Queued in the same breath, so a page closing inside the debounce flushes both or neither.
                // A mark that lands without its price is ignored on load (see markBacked)
                if (seen) {
                    writes.push(
                        storage.setJSON(this.getSeenKey(state.characterId), seen, 'settings', false, {
                            fold: (stored, held) => mergeSeen(stored, held),
                        })
                    );
                }
                const [saved, marked = true] = await Promise.all(writes);
                if (seen && !(saved && marked)) state.seenDirty = true;
                return saved;
            } catch (error) {
                console.error('[TradeHistory] Failed to save history:', error);
                return false;
            }
        };
        // One save at a time, in order: two interleaved read-merge-writes could
        // each miss the other's entries
        this._saveChain = (this._saveChain || Promise.resolve()).then(run, run);
        return this._saveChain;
    }

    /**
     * Forget a save that has not run yet.
     *
     * Nothing in the feature needs this — the only caller is the test suite,
     * resetting a pending timer between cases so one test's gathered save
     * cannot land during the next. It is kept for that: the alternative is a
     * test reaching into `_saveTimer` and calling `clearTimeout` itself, which
     * is the same thing with the knowledge of how saves are scheduled moved
     * somewhere it does not belong.
     */
    _cancelScheduledSave() {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
    }

    /**
     * Ask for a save, gathering anything else that arrives first.
     *
     * The pre-write read is the expensive half, and a burst of fills only needs
     * one of them: whatever the burst records is in `this.history` by the time
     * the timer runs.
     */
    scheduleSave() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this.saveHistory();
        }, SAVE_COALESCE_MS);
    }

    /**
     * Make any gathered save happen now.
     * @returns {Promise<boolean|undefined>} The write in flight, if there is one
     */
    async flushSave() {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
            this.saveHistory();
        }
        return this._saveChain;
    }

    /**
     * Handle market_listings_updated WebSocket message
     * @param {Object} data - Market update data
     */
    handleMarketUpdate(data) {
        if (!data.endMarketListings) return;

        let hasChanges = false;

        // Process each completed order
        const observedAt = Date.now();
        data.endMarketListings.forEach((order) => {
            // Only track orders that actually filled
            if (order.filledQuantity === 0) return;
            if (order.id !== undefined && this._seenFills.get(order.id)?.[1] === order.filledQuantity) return;

            const key = `${order.itemHrid}:${order.enhancementLevel || 0}`;
            if (order.id !== undefined) {
                // Re-inserted so the cap drops the listings untouched longest
                this._seenFills.delete(order.id);
                const stamp = order.isSell ? 'sellAt' : 'buyAt';
                this._seenFills.set(order.id, [order.id, order.filledQuantity, key, stamp, observedAt]);
                this._seenDirty = true;
            }

            // Get existing history for this item or create new
            const itemHistory = this.history[key] || {};

            // Update buy or sell price
            if (order.isSell) {
                itemHistory.sell = order.price;
                itemHistory.sellAt = observedAt;
            } else {
                itemHistory.buy = order.price;
                itemHistory.buyAt = observedAt;
            }

            this.history[key] = itemHistory;
            hasChanges = true;
        });

        // Save to storage if any changes
        if (hasChanges) {
            this.scheduleSave();
        }
    }

    /**
     * Get trade history for a specific item
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level (default 0)
     * @returns {Object|null} { buy, buyAt, sell, sellAt } or null if no history
     */
    getHistory(itemHrid, enhancementLevel = 0) {
        const own = this.history[`${itemHrid}:${enhancementLevel}`] || null;
        // A belt traded before the 2026-12-13 rename is recorded under its old hrid: per side, the newer fill wins
        const otherHrid = otherBeltHrid(itemHrid);
        const other = otherHrid ? this.history[`${otherHrid}:${enhancementLevel}`] || null : null;
        if (!other) return own;
        if (!own) return other;
        const merged = { ...own };
        for (const [side, at] of [
            ['buy', 'buyAt'],
            ['sell', 'sellAt'],
        ]) {
            if (other[side] !== undefined && (own[side] === undefined || (other[at] || 0) > (own[at] || 0))) {
                merged[side] = other[side];
                merged[at] = other[at];
            }
        }
        return merged;
    }

    /**
     * Check if history data is loaded
     * @returns {boolean}
     */
    isReady() {
        return this.isLoaded;
    }

    /**
     * Disable the feature
     */
    disable() {
        noteTeardown(this);
        this.initPromise = null;
        try {
            if (this.marketUpdateHandler) {
                dataManager.off('market_listings_updated', this.marketUpdateHandler);
                this.marketUpdateHandler = null;
            }
            // Anything gathered but not yet written goes now, or it goes nowhere
            this.flushSave();

            // Don't clear history data, just stop tracking
            this.isInitialized = false;
        } catch (error) {
            console.error('[Trade History] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Handle character switch - clear old data and reinitialize
     */
    async handleCharacterSwitch() {
        // Disable first to clean up old handlers; the save it flushes holds the departing state
        this.disable();

        // Cleared before anything is awaited: the registry initializes the arriving character from a later
        // step, and must find nothing of the departing one's
        this._state = this._freshState();
        this.isLoaded = false;

        // Reinitialize with new character
        await this.initialize();
    }
}

const tradeHistory = new TradeHistory();
tradeHistory.setupSettingListener();

// Setup character switch handler. Always reset in-memory state, even while
// the feature is off: initialize() itself no-ops until the setting is on,
// but if we only reset while it's on, toggling the feature off, switching
// characters, then back on leaves the previous character's `history` map in
// memory. loadHistory() then merges the new character's stored data
// underneath that stale copy instead of replacing it, corrupting the new
// character's price history.
dataManager.on('character_switched', () => {
    tradeHistory.handleCharacterSwitch();
});

onSyncPullApplied((written) => tradeHistory._adoptPulled(written));

export default tradeHistory;
