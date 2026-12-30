/**
 * Marketplace API Module
 * Fetches and caches market price data from the MWI marketplace API
 */

import connectionState from '../core/connection-state.js';
import storage from '../core/storage.js';
import { gameOrigin, liveGameOrigin, isTestServer } from '../utils/game-server.js';
import networkAlert from '../features/market/network-alert.js';
import { learnUsualPrices, usualPriceIn } from './usual-prices.js';

/**
 * The band module, late-bound off the Utils bundle. Core loads before Utils,
 * so a module import here would inline a second copy of the band cache into
 * the Core bundle — exactly the duplication the bundle-sharing check forbids.
 * Before Utils lands (a few ms at startup) prices pass through unbanded,
 * which is what they always were.
 * @returns {Object|null} `Toolasha.Utils.marketValues`, or null before Utils loads
 */
function marketValues() {
    return (typeof window !== 'undefined' && window.Toolasha?.Utils?.marketValues) || null;
}

/**
 * Device-level mirror of the "use live-server prices" setting (written by config, read here).
 * The setting itself is character-scoped and loads after the startup market fetch, so the
 * fetch reads this copy. Under the `Toolasha_marketAPI_` prefix so sync leaves it device-local.
 */
export const LIVE_PRICES_MIRROR_KEY = 'Toolasha_marketAPI_livePrices';

/**
 * Whether the game last had its price ranges switched off, one record per server: `{ off, at }`. The answer
 * only arrives with an order book, so without it every reload would price on a guessed range until the player
 * opened an item. Under the `Toolasha_marketAPI_` prefix so sync leaves it device-local: a device reads it off
 * the server itself.
 */
const RANGE_STATE_KEY = 'Toolasha_marketAPI_priceRanges';
/** A book that says what the stored record already says rewrites it only once the record is this old */
const RANGE_STATE_REWRITE_MS = 10 * 60 * 1000;
/** How long a stored "the ranges are on" is taken at its word: the game switches them off without telling anyone */
const RANGES_ON_TRUST_MS = 24 * 60 * 60 * 1000;
/**
 * What a page starts from when nothing recent says the ranges are on. A price held loosely around the usual one is
 * at worst out of reach by less than that; one cut to a range that no longer exists is a cost the player cannot buy at,
 * and it stands until an item is opened. At time 0, so any book and any stored record overrules it.
 */
const RANGES_ASSUMED_OFF = Object.freeze({ off: true, at: 0 });

/**
 * What each item usually costs, one record per server, learned from the hourly market files (`usual-prices.js`): the
 * figure net worth counts a fake sell offer at. Under the `Toolasha_marketAPI_` prefix so sync leaves it device-local:
 * every device learns the same from the same files.
 */
const USUAL_PRICES_KEY = 'Toolasha_marketAPI_usualPrices';

/**
 * Whether a state of the ranges can still be taken at its word. "Off" always can: without a record that is what is
 * assumed. A stamp ahead of the clock says nothing about its age.
 * @param {{off: boolean, at: number}|null} state - A stored or observed state
 * @param {number} now - Now, in ms
 * @returns {boolean}
 */
function isRangeStateCurrent(state, now) {
    if (typeof state?.off !== 'boolean' || !Number.isFinite(state.at)) return false;
    const age = now - state.at;
    return state.off || (age >= 0 && age < RANGES_ON_TRUST_MS);
}

/** Appended to every cache key while the data comes from the live server, so the two never mix */
const LIVE_KEY_SUFFIX = '_live';

/** Fewer sales than this in the market file are not evidence of what an item trades at */
const MIN_TRADES_FOR_AVERAGE = 5;
/** A market file older than this no longer says what an item trades at now */
const TRADED_AVERAGE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** Thrown inside _fetchInner to route a deferred (skipped) fetch to the cache fallback */
class DeferredFetch extends Error {}

/**
 * Parse a Retry-After header (delta-seconds or an HTTP date) into milliseconds.
 * @param {string|null|undefined} value - Header value
 * @returns {number|undefined} Milliseconds to wait, or undefined when absent/unparseable
 */
function parseRetryAfter(value) {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
    const date = Date.parse(trimmed);
    return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/**
 * MarketAPI class handles fetching and caching market price data
 */
class MarketAPI {
    constructor() {
        // Where the snapshot comes from, and the cache keys that belong to that source.
        // Set by _applySource(); the page's own host until the mirror says otherwise.
        this.liveSourced = false;
        this._applySource(false);

        // Cache settings
        this.CACHE_DURATION = 15 * 60 * 1000; // 15 minutes in milliseconds
        this.CACHE_KEY_MIGRATION = 'Toolasha_marketAPI_migration_version';
        this.CURRENT_MIGRATION_VERSION = 1; // Increment this when patches need to be cleared

        /**
         * Persisted "do not ask the API again before" record: { until: ms, rateLimited: boolean }.
         * Global, not character-scoped, and under the `Toolasha_marketAPI_` prefix so sync leaves it
         * device-local. Without it every page reload with an expired cache re-hit a refusing API.
         */
        // (CACHE_KEY_RETRY is set per source by _applySource())
        /** A failed fetch defers the next try this long (or the Retry-After, if larger) */
        this.FAILURE_DEFER_MS = 60 * 1000;
        /** A 403/429 defers the next try this long (or the Retry-After, if larger) */
        this.RATE_LIMIT_DEFER_MS = 5 * 60 * 1000;
        /** No deferral is honored past this, so a bad Retry-After or a clock step cannot park the feed */
        this.MAX_DEFER_MS = 60 * 60 * 1000;
        // Bumped by every fetch that actually landed fresh data, so a caller can tell it from a fallback
        this._freshFetches = 0;
        // When the API may next be asked after it served a copy older than the one held. This page's memory
        // only: the stored cache is left to expire, so a reload asks again and takes whatever is served
        this._olderCopyHoldUntil = 0;

        // Current market data
        this.marketData = null;
        this.lastFetchTimestamp = null;
        this.errorLog = [];

        // Price patches from order book data (fresher than API)
        // Structure: { "itemHrid:enhLevel": { a: ask, b: bid, timestamp: ms } }
        this.pricePatchs = {};

        // Event listeners for price updates
        this.listeners = [];
        /** How long a burst of price patches is gathered before the listeners hear once */
        this.NOTIFY_COALESCE_MS = 100;
        this._notifyTimer = null;
        /** What the burst waiting on that timer changed, handed to the listeners with it */
        this._pendingChange = null;

        // A versioned log of what moved, for readers that keep derived figures of their own (the
        // net-worth enhancement costs) and need to drop only the ones a change reached. See
        // changesSince(). Bumped only when a price getPrice() returns can actually differ.
        this.priceVersion = 0;
        this._changeLog = [];
        /** Entries kept; a reader further behind than this is told everything changed */
        this.CHANGE_LOG_LIMIT = 512;
        /** The newest version that has dropped out of the log */
        this._changeLogFloor = 0;

        /** Active getPrice() read recorders, see recordPriceReads() */
        this._readRecorders = new Set();

        /** The band module this has been joined to, and the range state read from storage for it */
        this._joinedBands = null;
        this._storedRangeState = null;

        /** What items usually cost (see USUAL_PRICES_KEY); null while there is none, or none was read yet */
        this._usualPrices = null;
        this._usualPricesRead = false;

        /** The fetch currently running, shared by every concurrent caller */
        this._inFlightFetch = null;
        /** Whether that fetch was a forced one (a forced result satisfies anyone) */
        this._inFlightForce = false;

        /** Pending base-snapshot refresh timer, or null while a check runs or refresh is stopped. */
        this._autoRefreshInterval = null;
        this._autoRefreshRunning = false;
        /** Local expiry of the cache last accepted or written by this instance. */
        this._cacheExpiresAt = null;
        /** Invalidates a refresh callback that settles after stop/restart. */
        this._autoRefreshGeneration = 0;
        /**
         * Upper bound of the random delay added to each automatic check. Every open game tab
         * shares one cache and so one expiry; without a spread they would all fetch at that
         * instant. Spread out, the first tab refreshes the shared cache and the rest find it fresh.
         */
        this.AUTO_REFRESH_JITTER_MS = 60_000;
        /**
         * Web Lock one tab holds while its due check runs. The spread alone is not enough: a
         * hidden tab's timers are batched to whole minutes, so background tabs' checks still
         * coincide. Behind the lock the next tab re-reads the cache the first one just wrote.
         */
        this.REFRESH_LOCK_NAME = 'Toolasha_marketAPI_refresh';
        /** How long a due check waits on another tab's refresh (a hung request) before its own. */
        this.REFRESH_LOCK_WAIT_MS = 30_000;
    }

    /**
     * Re-check the base snapshot on its own cache cadence for the life of the page.
     * The tick deliberately calls unforced fetch(): the cache decides whether a network
     * request is due, and the existing in-flight dedup absorbs overlapping callers.
     */
    startAutoRefresh() {
        if (this._autoRefreshRunning) return;
        this._autoRefreshRunning = true;
        const generation = ++this._autoRefreshGeneration;
        const remaining = (this._cacheExpiresAt ?? 0) - Date.now();
        this._scheduleAutoRefresh(remaining > 0 ? remaining : this.CACHE_DURATION, generation);
    }

    /** Move a pending check to the expiry of a newly accepted cache or snapshot. */
    _alignAutoRefresh() {
        if (!this._autoRefreshRunning || this._autoRefreshInterval === null) return;
        clearTimeout(this._autoRefreshInterval);
        const remaining = (this._cacheExpiresAt ?? 0) - Date.now();
        this._scheduleAutoRefresh(remaining > 0 ? remaining : this.CACHE_DURATION, this._autoRefreshGeneration);
    }

    /**
     * Schedule one cache check, then align the next one to the cache that check observed.
     * The check lands a random 0–60 s after `delay` (see AUTO_REFRESH_JITTER_MS).
     * @param {number} delay - Milliseconds until the cache expires
     * @param {number} generation - Auto-refresh lifecycle generation
     * @private
     */
    _scheduleAutoRefresh(delay, generation) {
        const jitter = Math.floor(Math.random() * this.AUTO_REFRESH_JITTER_MS);
        this._autoRefreshInterval = setTimeout(async () => {
            this._autoRefreshInterval = null;
            try {
                if ((this._cacheExpiresAt ?? 0) <= Date.now()) await this._fetchUnderRefreshLock();
            } catch (error) {
                this.logError('Auto-refresh fetch failed', error);
            } finally {
                if (generation !== this._autoRefreshGeneration || !this._autoRefreshRunning) return;
                const remaining = (this._cacheExpiresAt ?? 0) - Date.now();
                this._scheduleAutoRefresh(remaining > 0 ? remaining : this.CACHE_DURATION, generation);
            }
        }, delay + jitter);
    }

    /**
     * Run a due check while holding the cross-tab refresh lock.
     *
     * Web Locks are released when their tab dies, so a tab closed mid-refresh cannot wedge the
     * others; a tab whose request hangs is waited on for REFRESH_LOCK_WAIT_MS at most. No Web
     * Locks API runs the check unguarded.
     * @returns {Promise<Object|null>} Whatever fetch() answers
     * @private
     */
    async _fetchUnderRefreshLock() {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (typeof locks?.request !== 'function') return this.fetch();

        const controller = new AbortController();
        const waitTimer = setTimeout(() => controller.abort(), this.REFRESH_LOCK_WAIT_MS);
        let granted = false;
        try {
            return await locks.request(this.REFRESH_LOCK_NAME, { signal: controller.signal }, () => {
                granted = true;
                clearTimeout(waitTimer);
                return this.fetch();
            });
        } catch (error) {
            if (granted) throw error;
            return this.fetch();
        } finally {
            clearTimeout(waitTimer);
        }
    }

    /**
     * Point the API at one source and give it that source's own cache keys.
     * Live-sourced data (read from the live server while on a test page) lives under
     * `_live`-suffixed keys, so a snapshot or a deferral from one source can never be
     * served as the other's.
     * @param {boolean} live - Whether the snapshot comes from the live server
     * @private
     */
    _applySource(live) {
        const suffix = live ? LIVE_KEY_SUFFIX : '';
        this.liveSourced = live;
        this.API_URL = `${live ? liveGameOrigin() : gameOrigin()}/game_data/marketplace.json`;
        this.CACHE_KEY_DATA = `Toolasha_marketAPI_json${suffix}`;
        this.CACHE_KEY_TIMESTAMP = `Toolasha_marketAPI_timestamp${suffix}`;
        this.CACHE_KEY_PATCHES = `Toolasha_marketAPI_patches${suffix}`;
        this.CACHE_KEY_RETRY = `Toolasha_marketAPI_retry${suffix}`;
    }

    /**
     * Read the live-prices mirror and switch source if it changed. Only a test server can
     * be live-sourced; on any other host the mirror is ignored. A switch drops the old
     * source's in-memory snapshot and patches so none of it is shown as the new source's.
     * @returns {Promise<void>}
     * @private
     */
    async _resolveSource() {
        let live = false;
        try {
            if (isTestServer()) {
                // tryGet tells a missing key (off) from a read that failed (keep the source as it is)
                const read = await storage.tryGet(LIVE_PRICES_MIRROR_KEY, 'settings');
                if (!read) return;
                live = read.found && read.value === true;
            }
        } catch (error) {
            console.warn('[MarketAPI] Could not read the live-prices setting:', error);
            return;
        }
        if (live === this.liveSourced) return;
        this._applySource(live);
        this.marketData = null;
        this.lastFetchTimestamp = null;
        this.pricePatchs = {};
        this._cacheExpiresAt = null;
        this._olderCopyHoldUntil = 0;
        this._recordChange({ full: true });
        // Whatever the new source then yields (or fails to), consumers must drop the old economy's figures
        this.notifyListeners();
        // and hear again when a fallback cache of the new source is installed below, which notifies nothing itself
        this._switchPending = true;
    }

    /**
     * The key of this page's server in storage. The page's own, whatever market the snapshot comes from: the
     * ranges are read off the page's order books.
     * @returns {string}
     * @private
     */
    _rangeStateKey() {
        return `${RANGE_STATE_KEY}_${isTestServer() ? 'test' : 'live'}`;
    }

    /**
     * Read what this server's price ranges last were. Awaited ahead of a snapshot being installed, so the first
     * prices of a session already follow it, and read again with every fetch, so a tab in which no item is opened
     * learns what another one saw.
     *
     * With no record, or one too old to vouch for ranges that were on, they are taken to be off until a book
     * answers ({@link RANGES_ASSUMED_OFF}). An assumption is never stored.
     * @returns {Promise<void>}
     * @private
     */
    async _loadRangeState() {
        // Whatever storage says: from here on a book that changes the state is heard and kept
        this._joinBands(marketValues());
        // A read that failed says nothing, so what an earlier one found stands for as long as it would have
        let record = this._storedRangeState;
        try {
            const read = await storage.tryGet?.(this._rangeStateKey(), 'settings');
            if (read) record = read.found ? read.value : null;
        } catch (error) {
            this.logError('Reading the price range state failed', error);
        }
        const now = Date.now();
        let state = isRangeStateCurrent(record, now) ? { off: record.off, at: record.at } : RANGES_ASSUMED_OFF;
        // This page's own book is no better once it is as old: dated just after it, or it would be refused
        const seen = marketValues()?.observedRangeState?.();
        if (seen && !isRangeStateCurrent(seen, now) && state.at <= seen.at) state = { off: true, at: seen.at + 1 };
        this._storedRangeState = state;
        // Read again: the module may have loaded meanwhile. One not here yet is handed the state when it joins
        if (!this._joinBands(marketValues())) this._joinedBands?.adoptStoredRangeState?.(state.off, state.at);
    }

    /**
     * Keep the state an order book just showed.
     * @param {boolean} off - Whether the ranges are off
     * @param {number} at - When the book arrived
     * @returns {Promise<void>}
     * @private
     */
    async _saveRangeState(off, at) {
        try {
            await storage.update?.(
                this._rangeStateKey(),
                (current) => {
                    const age = at - Number(current?.at);
                    // Several tabs write this, and the newest book is right. A stamp ahead of the clock is no book's
                    if (age < 0 && Number(current.at) <= Date.now()) return undefined;
                    if (current?.off === off && age >= 0 && age < RANGE_STATE_REWRITE_MS) return undefined;
                    return { off, at };
                },
                'settings'
            );
        } catch (error) {
            this.logError('Saving the price range state failed', error);
        }
    }

    /**
     * @returns {string} The key of this page's server's usual prices in storage
     * @private
     */
    _usualPricesKey() {
        return `${USUAL_PRICES_KEY}_${isTestServer() ? 'test' : 'live'}`;
    }

    /**
     * Read what items usually cost, once a page and ahead of the first snapshot, so the first net worth already has
     * it. A read that failed is tried again with the next fetch; until then net worth holds an offer to the average
     * paid and the game's value.
     * @returns {Promise<void>}
     * @private
     */
    async _loadUsualPrices() {
        if (this._usualPricesRead) return;
        try {
            const read = await storage.tryGet?.(this._usualPricesKey(), 'settings');
            if (!read) return;
            this._usualPricesRead = true;
            if (read.found) this._adoptUsualPrices(read.value);
        } catch (error) {
            this.logError('Reading the usual prices failed', error);
        }
    }

    /**
     * Learn what items usually cost from the snapshot held. Worked out from the stored record, in one step with
     * writing it, so several tabs learn from a file once. Only from this page's own market.
     * @returns {Promise<void>}
     * @private
     */
    async _learnUsualPrices() {
        const bands = marketValues();
        const { marketData, lastFetchTimestamp: at } = this;
        if (!bands || !marketData || this.liveSourced || !(at > 0) || this._usualPrices?.at >= at) return;
        bands.refreshMarketValues?.();
        const knownOf = (itemHrid, level, entry) => ({
            paid: entry.v >= MIN_TRADES_FOR_AVERAGE ? entry.p : null,
            value: bands.marketValueFor?.(itemHrid, level) ?? null,
        });
        let learned = null;
        try {
            await storage.update?.(
                this._usualPricesKey(),
                (current) => {
                    learned = learnUsualPrices(current, marketData, at, knownOf);
                    return learned === current ? undefined : learned;
                },
                'settings'
            );
        } catch (error) {
            this.logError('Saving the usual prices failed', error);
        }
        if (learned) this._adoptUsualPrices(learned);
    }

    /**
     * Take a record of usual prices, and tell every reader of the prices it can move: net worth keeps costs worked
     * out from them.
     * @param {Object} record - See `learnUsualPrices`
     * @private
     */
    _adoptUsualPrices(record) {
        const before = this._usualPrices;
        if (!record?.items || before?.at >= record.at) return;
        this._usualPrices = record;
        // Nothing is priced yet
        if (!this.marketData) return;
        const bands = marketValues();
        const moved = new Set();
        for (const [itemHrid, levels] of Object.entries(record.items)) {
            for (const level of Object.keys(levels)) {
                const was = usualPriceIn(before, itemHrid, level);
                const now = usualPriceIn(record, itemHrid, level);
                if (now === null || now === was) continue;
                const key = `${itemHrid}:${level}`;
                const entry = this.marketData[itemHrid]?.[level];
                const value = bands?.marketValueFor?.(itemHrid, level);
                const highest = Math.max(entry?.a || 0, entry?.p || 0, this.pricePatchs[key]?.a || 0, value || 0);
                const lowest = Math.min(entry?.p || Infinity, value || Infinity, now, was ?? now);
                // Only an offer or an estimate 10 times above what is known is counted at it (`holdAbsurdAsk`)
                if (was === null || highest > 10 * lowest) moved.add(key);
            }
        }
        if (moved.size === 0) return;
        this._recordChange({ keys: moved });
        this.scheduleNotify({ keys: moved });
    }

    /**
     * Hand the band module what it cannot import: the market file's trades, what items usually cost, the stored state
     * of the price ranges and somewhere to report a change of it. The module loads later than this one, so this runs
     * on first use.
     * @param {Object|null} bands - The band module
     * @returns {boolean} True when this call joined it
     * @private
     */
    _joinBands(bands) {
        if (!bands || bands === this._joinedBands) return false;
        this._joinedBands = bands;
        bands.setTradedAverageSource?.(
            (hrid, level) => this.getTradedAverage(hrid, level),
            (hrid, level) => usualPriceIn(this._usualPrices, hrid, level)
        );
        // A snapshot that landed before the module did
        this._learnUsualPrices();
        const stored = this._storedRangeState;
        if (stored) bands.adoptStoredRangeState?.(stored.off, stored.at);
        const seen = bands.observedRangeState?.();
        if (seen) this._saveRangeState(seen.off, seen.at);
        bands.setRangeStateListener?.(({ off, at, changed, observed }) => {
            // Every price may read differently now, and no order book says so: an unnamed change is a full one
            if (changed) this.scheduleNotify();
            if (observed) this._saveRangeState(off, at);
        });
        return true;
    }

    /** Stop the page-lifetime base-snapshot refresh interval. */
    stopAutoRefresh() {
        if (!this._autoRefreshRunning) return;
        this._autoRefreshRunning = false;
        if (this._autoRefreshInterval !== null) clearTimeout(this._autoRefreshInterval);
        this._autoRefreshInterval = null;
        this._autoRefreshGeneration += 1;
    }

    /**
     * Fetch market data from API or cache.
     *
     * Concurrent callers share one request: several features fetch at startup
     * behind nothing but an `isLoaded()` check, and marketplace.json is
     * rate-limited — a burst of parallel fetches is exactly what trips its
     * CloudFront 403 (see the catch below). A force request arriving behind a
     * plain in-flight one waits it out and then refreshes — sequential, so
     * still never a burst.
     *
     * @param {boolean} forceFetch - Force a fresh fetch even if cache is valid
     * @param {Object} [options] - Fetch options
     * @param {boolean} [options.ignoreFailureDeferral] - A user-initiated fetch may skip a plain
     *   60 s failure deferral; a 403/429 deferral is always honored
     * @returns {Promise<Object|null>} Market data object or null if failed
     */
    async fetch(forceFetch = false, options = {}) {
        // Several forced callers can pile up behind one plain in-flight fetch
        // (e.g. a manual refresh button and a patch-driven invalidation firing
        // at once). Each waits the plain fetch out, but only the first should
        // then start a new request — everyone who resumes afterward has to
        // re-check whether another forced caller already claimed the slot, or
        // they would all fire their own refresh in parallel, which is exactly
        // the burst this dedup exists to prevent.
        for (;;) {
            if (!this._inFlightFetch) break;
            if (!forceFetch || this._inFlightForce) return this._inFlightFetch;
            const waited = this._inFlightFetch;
            await waited.catch(() => {});
            if (this._inFlightFetch && this._inFlightFetch !== waited) continue;
            break;
        }

        const run = this._fetchInner(forceFetch, options);
        this._inFlightFetch = run;
        this._inFlightForce = forceFetch;
        try {
            return await run;
        } finally {
            if (this._inFlightFetch === run) {
                this._inFlightFetch = null;
                this._inFlightForce = false;
            }
        }
    }

    /**
     * The actual fetch, always reached through `fetch()`'s in-flight dedup.
     * @param {boolean} forceFetch - Force a fresh fetch even if cache is valid
     * @param {Object} [options] - See fetch()
     * @returns {Promise<Object|null>} Market data object or null if failed
     * @private
     */
    async _fetchInner(forceFetch = false, options = {}) {
        await this._resolveSource();
        await this._loadRangeState();
        await this._loadUsualPrices();
        // Check cache first (unless force fetch)
        if (!forceFetch) {
            const cached = await this.getCachedData();
            if (cached) {
                this._cacheExpiresAt = cached.cachedAt + this.CACHE_DURATION;
                this._alignAutoRefresh();
                // API timestamp is in seconds, converted for comparison with Date.now(). A re-read
                // of the snapshot already in memory (most fetch() calls, behind no isLoaded check)
                // replaces nothing.
                const replaced = this._installSnapshot(cached.data, cached.timestamp);
                // Load patches from storage
                await this.loadPatches();
                // Hide alert on successful cache load
                networkAlert.hide();
                // Notify listeners (initial load). A re-read tells them only what the patch merge moved.
                this.notifyListeners(replaced ? undefined : { full: false });
                return this.marketData;
            }
        }

        // The API last served a copy older than the one held, so nothing was stored and the cache above reads
        // as expired. Without this every unforced call would ask again; one cycle later they may
        const hold = this._olderCopyHoldUntil - Date.now();
        if (!forceFetch && this.marketData && hold > 0 && hold <= this.CACHE_DURATION) {
            this._cacheExpiresAt = this._olderCopyHoldUntil;
            this._alignAutoRefresh();
            await this.loadPatches();
            this.notifyListeners({ full: false });
            return this.marketData;
        }

        this._cacheExpiresAt = null;

        if (!connectionState.isConnected()) {
            const cachedFallback = await storage.getJSON(this.CACHE_KEY_DATA, 'settings', null);
            if (cachedFallback?.marketData) {
                this._installSnapshot(cachedFallback.marketData, cachedFallback.timestamp);
                // Load patches from storage
                await this.loadPatches();
                this._notifyAfterSwitch();
                console.warn('[MarketAPI] Skipping fetch; disconnected. Using cached data.');
                return this.marketData;
            }

            console.warn('[MarketAPI] Skipping fetch; disconnected and no cache available');
            return null;
        }

        // A recent refusal or failure defers the next request, across reloads and tabs
        let rateLimited = false;
        let deferral = await this.getDeferral();
        if (deferral && options.ignoreFailureDeferral && !deferral.rateLimited) deferral = null;
        if (deferral) {
            rateLimited = deferral.rateLimited;
            this._cacheExpiresAt = deferral.until;
            console.warn(
                `[MarketAPI] Skipping fetch; deferred until ${new Date(deferral.until).toISOString()} after a recent ` +
                    (deferral.rateLimited ? 'rate-limit' : 'failure')
            );
        }

        // Try to fetch fresh data
        try {
            if (deferral) throw new DeferredFetch();
            const requestStartedAt = Date.now();
            const response = await this.fetchFromAPI();

            if (response) {
                // Cache the fresh data, unless it is an older copy than the one held: stored, it would be
                // served to a reload or another tab as current for a whole cycle
                const refused = this._isOlderThanHeld(response.timestamp);
                const cacheWritten = refused ? null : this.cacheData(response);
                this._olderCopyHoldUntil = refused ? Date.now() + this.CACHE_DURATION : 0;
                if (refused) {
                    console.warn('[MarketAPI] The API served an older copy than the one held; keeping the newer one');
                    this._cacheExpiresAt = this._olderCopyHoldUntil;
                    this._alignAutoRefresh();
                }
                // A fetch can land the very snapshot already held (the feed has not moved on yet)
                const replaced = this._installSnapshot(response.marketData, response.timestamp);
                // Load patches from storage (they may still be fresher than new API data)
                await this.loadPatches();
                // Hide alert on successful fetch
                networkAlert.hide();
                // Notify listeners of price update
                this.notifyListeners(replaced ? undefined : { full: false });
                // Settled before returning, so a tab waiting on the refresh lock reads this copy
                await cacheWritten;
                await this.clearDeferral(requestStartedAt);
                // A thrown-away older copy is not an update; the same copy served again still is one
                if (!refused) this._freshFetches += 1;
                return this.marketData;
            }
        } catch (error) {
            if (!(error instanceof DeferredFetch)) {
                rateLimited = await this._handleFetchError(error);
            }
        }

        // Fallback: Try to use expired cache
        const expiredCache = await storage.getJSON(this.CACHE_KEY_DATA, 'settings', null);
        if (expiredCache) {
            console.warn('[MarketAPI] Using expired cache as fallback');
            this._installSnapshot(expiredCache.marketData, expiredCache.timestamp);
            // Load patches from storage
            await this.loadPatches();
            this._notifyAfterSwitch();
            // Show alert when using expired cache
            networkAlert.show(
                rateLimited ? '⚠️ Market API rate-limited — using cached prices' : '⚠️ Using outdated market data'
            );
            return this.marketData;
        }

        // Total failure - show alert
        console.error('[MarketAPI] ❌ No market data available');
        networkAlert.show(rateLimited ? '⚠️ Market API rate-limited — no market data' : '⚠️ Market data unavailable');
        return null;
    }

    /**
     * Log a failed fetch and persist the deferral it earns.
     * marketplace.json is rate-limited by the game: a burst of requests (often several
     * userscripts hitting it at once) trips a temporary CloudFront 403 (429 is the explicit
     * rate-limit status). Call that out plainly instead of as a generic fetch failure.
     * @param {Error & {status?: number, retryAfterMs?: number}} error - The fetch error
     * @returns {Promise<boolean>} Whether the failure was a 403/429
     * @private
     */
    async _handleFetchError(error) {
        const rateLimited = error?.status === 403 || error?.status === 429;
        if (rateLimited) {
            console.warn(
                `[MarketAPI] marketplace.json returned ${error.status} — the game rate-limits this file and a burst ` +
                    'of fetches (often several userscripts at once) trips a temporary block. Falling back to cached ' +
                    'prices; it retries after a persisted cooldown (at least 5 minutes, or the Retry-After if longer).'
            );
        }
        this.logError(rateLimited ? `Rate limited (${error.status})` : 'Fetch failed', error);
        await this.recordDeferral(rateLimited, error?.retryAfterMs);
        return rateLimited;
    }

    /**
     * Read the persisted retry deferral, if one is still in the future.
     * @returns {Promise<{until: number, rateLimited: boolean}|null>} Active deferral or null
     */
    async getDeferral() {
        try {
            const record = await storage.getJSON(this.CACHE_KEY_RETRY, 'settings', null);
            const until = Number(record?.until);
            if (!Number.isFinite(until)) return null;
            const remaining = until - Date.now();
            // Past, or further out than any deferral we write (the clock stepped back): ignore it
            if (!(remaining > 0 && remaining <= this.MAX_DEFER_MS)) return null;
            return { until, rateLimited: Boolean(record.rateLimited) };
        } catch (error) {
            this.logError('Reading the retry deferral failed', error);
            return null;
        }
    }

    /**
     * Persist a deferral after a failed fetch.
     * @param {boolean} rateLimited - 403/429 (5 min) rather than a plain failure (60 s)
     * @param {number} [retryAfterMs] - Server-requested wait; the larger of this and the base applies
     * @returns {Promise<void>}
     */
    async recordDeferral(rateLimited, retryAfterMs) {
        const base = rateLimited ? this.RATE_LIMIT_DEFER_MS : this.FAILURE_DEFER_MS;
        const wait = Math.min(Math.max(base, Number.isFinite(retryAfterMs) ? retryAfterMs : 0), this.MAX_DEFER_MS);
        const now = Date.now();
        let record = { until: now + wait, rateLimited, at: now };
        try {
            // Merge with what another tab may have written: keep the later deadline, and never
            // downgrade an active rate-limit to a plain failure
            const result = await storage.update(
                this.CACHE_KEY_RETRY,
                (current) => {
                    const currentUntil = Number(current?.until);
                    const active =
                        Number.isFinite(currentUntil) && currentUntil > now && currentUntil - now <= this.MAX_DEFER_MS;
                    if (!active) return record;
                    return {
                        until: Math.max(currentUntil, record.until),
                        rateLimited: Boolean(current.rateLimited) || rateLimited,
                        at: Math.max(Number(current.at) || 0, now),
                    };
                },
                'settings'
            );
            if (result?.value) record = result.value;
        } catch (error) {
            this.logError('Saving the retry deferral failed', error);
        }
        this._cacheExpiresAt = record.until;
        // The auto-refresh check was scheduled for the old cache expiry: move it to the retry time
        this._alignAutoRefresh();
    }

    /**
     * Forget the deferral after a successful fetch, unless another tab recorded a newer one while
     * this request was in flight: that refusal is later news than this success.
     * @param {number} [requestStartedAt] - When the successful request was sent
     * @returns {Promise<void>}
     */
    async clearDeferral(requestStartedAt = Infinity) {
        try {
            await storage.update(
                this.CACHE_KEY_RETRY,
                (current) => {
                    if (current == null) return undefined;
                    return Number(current.at) > requestStartedAt ? undefined : null;
                },
                'settings'
            );
        } catch (error) {
            this.logError('Clearing the retry deferral failed', error);
        }
    }

    /**
     * When a user-initiated refresh may next hit the API, if a 403/429 deferral blocks it.
     * @returns {Promise<number>} Epoch ms, or 0 when nothing blocks
     */
    async getRateLimitRetryAt() {
        const deferral = await this.getDeferral();
        return deferral?.rateLimited ? deferral.until : 0;
    }

    /**
     * Fetch from API endpoint
     * @returns {Promise<Object|null>} API response or null
     */
    async fetchFromAPI() {
        try {
            const response = await fetch(this.API_URL);

            if (!response.ok) {
                // Carry the status so fetch() can tell a rate-limit (403/429) from
                // any other failure and message the player accordingly.
                const error = new Error(`HTTP ${response.status}: ${response.statusText}`);
                error.status = response.status;
                error.retryAfterMs = parseRetryAfter(response.headers?.get?.('Retry-After'));
                throw error;
            }

            const data = await response.json();

            // Validate response structure
            if (!data.marketData || typeof data.marketData !== 'object') {
                throw new Error('Invalid API response structure');
            }

            return data;
        } catch (error) {
            console.error('[MarketAPI] API fetch error:', error);
            throw error;
        }
    }

    /**
     * Get cached data if valid
     * @returns {Promise<Object|null>} { data, timestamp, cachedAt } or null if invalid/expired
     */
    async getCachedData() {
        const cachedTimestamp = await storage.get(this.CACHE_KEY_TIMESTAMP, 'settings', null);
        const cachedData = await storage.getJSON(this.CACHE_KEY_DATA, 'settings', null);

        if (!cachedTimestamp || !cachedData) {
            return null;
        }

        // Check if cache is still valid. A negative age is a stamp from the
        // future — the clock stepped back (an NTP correction, a manual change)
        // since the write — and counts as expired rather than as freshness: read
        // as valid, it pins the snapshot until the clock catches up, which can
        // be hours of prices quoted as current. The same reading `updatePrices`
        // makes of a sighting from the future.
        const now = Date.now();
        const age = now - cachedTimestamp;

        if (!(age >= 0 && age < this.CACHE_DURATION)) {
            return null;
        }

        return {
            data: cachedData.marketData,
            timestamp: cachedData.timestamp,
            cachedAt: cachedTimestamp,
        };
    }

    /**
     * Cache market data.
     *
     * Written immediately, not through the storage debounce: other tabs decide whether to fetch
     * by reading this cache, and a copy parked for 3 s is one they cannot see.
     * @param {Object} data - API response to cache
     * @returns {Promise<void>} Settles once both writes have been handed to storage
     */
    async cacheData(data) {
        const cachedAt = Date.now();
        this._cacheExpiresAt = cachedAt + this.CACHE_DURATION;
        this._alignAutoRefresh();
        try {
            await Promise.all([
                storage.setJSON(this.CACHE_KEY_DATA, data, 'settings', true),
                storage.set(this.CACHE_KEY_TIMESTAMP, cachedAt, 'settings', true),
            ]);
        } catch (error) {
            this.logError('Caching the snapshot failed', error);
        }
    }

    /**
     * Get price for an item.
     *
     * Two callers ask two things. One values something with the answer, which is the default; the other compares
     * an order with what stands on the board, and passes `quote`. They differ only while the game has its price
     * ranges off and the player has price checks on: a value is then held to what the item is really worth
     * (`holdToTrades` in market-values.js) and the side it moved is marked `askEstimated`/`bidEstimated`, since nobody
     * offers that price, where a quote is the price on the board however far out, so a rival's order is never read as
     * another price. Inside net worth's `withAbsurdAsksHeld` scope a value's absurd ask also reads as the usual
     * price, unmarked and with price checks off too (`holdAbsurdAsk`).
     * @param {string} itemHrid - Item HRID (e.g., "/items/cheese")
     * @param {number} enhancementLevel - Enhancement level (default: 0)
     * @param {{quote?: boolean, standing?: boolean}} [options] - `quote` for the order on the board rather than a
     *   value; `standing` for the order exactly as it stands, moved by nothing, with a buy offer under a range the
     *   game sent left out (the game refuses a sale there). A range only worked out from the value drops nothing
     * @returns {{ask: number|null, bid: number|null, askEstimated?: true, bidEstimated?: true}|null} Null if not
     *   found. A mark means the side is no order on the board: never buy, sell or undercut by it
     */
    getPrice(itemHrid, enhancementLevel = 0, options = {}) {
        // Every price this returns is a cached snapshot, so a figure parked
        // outside the game's tradable range is one no order could actually
        // reach — clamp it to the band here, once, and every caller (present
        // and future) inherits banded prices. A missing side stays null: the
        // band never invents a price where the book has none.
        const bands = marketValues();
        bands?.refreshMarketValues();
        if (bands !== this._joinedBands) this._joinBands(bands);
        const normalizeMarketPriceValue = (value) => {
            if (typeof value !== 'number') {
                return null;
            }

            // A price of 0 is not a real quote — the marketplace's price grid has a
            // minimum step of 1 and snaps anything at or below it up to 2, so nothing
            // ever legitimately trades at 0. Reading it as absent (like a missing side)
            // keeps the "the band never invents a price" contract regardless of whether
            // bands are loaded yet.
            if (value <= 0) {
                return null;
            }

            return bands ? bands.clampToBand(value, itemHrid, enhancementLevel, { foreign: this.liveSourced }) : value;
        };
        const bookOf = (rawAsk, rawBid) => {
            if (options?.standing) {
                const sent = this.liveSourced ? null : bands?.sentBandFor?.(itemHrid, enhancementLevel);
                const bid = rawBid > 0 && !(sent && rawBid < sent.min) ? rawBid : null;
                return { ask: rawAsk > 0 ? rawAsk : null, bid };
            }
            const book = { ask: normalizeMarketPriceValue(rawAsk), bid: normalizeMarketPriceValue(rawBid) };
            if (options?.quote || !bands?.areTradableRangesOff?.()) return book;
            const foreign = { foreign: this.liveSourced };
            const held = bands.holdToTrades(book.ask, book.bid, itemHrid, enhancementLevel, foreign);
            // Net worth's own reads only: see withAbsurdAsksHeld() in market-values.js
            if (bands.absurdAsksHeld?.()) {
                held.ask = bands.holdAbsurdAsk(held.ask, itemHrid, enhancementLevel, { ...foreign, bid: held.bid });
            }
            return held;
        };

        // Check for fresh patch first
        const patchKey = `${itemHrid}:${enhancementLevel}`;
        if (this._readRecorders.size !== 0) {
            for (const recorder of this._readRecorders) recorder.keys.add(patchKey);
        }
        const patch = this.pricePatchs[patchKey];

        if (patch && patch.timestamp > this.lastFetchTimestamp) {
            // Patch is fresher than API data - use it
            return bookOf(patch.a, patch.b);
        }

        // Fall back to API data
        if (!this.marketData) {
            console.warn('[MarketAPI] ⚠️ No market data available');
            return null;
        }

        const priceData = this.marketData[itemHrid];

        if (!priceData || typeof priceData !== 'object') {
            // Item not in market data at all
            return null;
        }

        // Market data is organized by enhancement level
        // { 0: { a: 1000, b: 900 }, 2: { a: 5000, b: 4500 }, ... }
        const price = priceData[enhancementLevel];

        if (!price) {
            // No price data for this enhancement level
            return null;
        }

        return bookOf(price.a, price.b); // a: sell offers, b: buy offers
    }

    /**
     * The average price really paid for an item in the market file's last period, when it says enough to be
     * evidence: at least {@link MIN_TRADES_FOR_AVERAGE} sold, in a recent file of this page's own server.
     * @param {string} itemHrid - Item
     * @param {number} [enhancementLevel] - Enhancement level
     * @returns {number|null} Null when the file does not say
     */
    getTradedAverage(itemHrid, enhancementLevel = 0) {
        if (this.liveSourced || Date.now() - this.lastFetchTimestamp > TRADED_AVERAGE_MAX_AGE_MS) return null;
        const entry = this.marketData?.[itemHrid]?.[enhancementLevel];
        return entry && entry.v >= MIN_TRADES_FOR_AVERAGE && entry.p > 0 ? entry.p : null;
    }

    /**
     * When the price this returns for an item was last known to be current, in ms
     * since the epoch.
     *
     * A write-through patch (e.g. a Mooket refresh) carries its own time and wins
     * when it is newer than the snapshot; otherwise the figure is as old as the
     * whole `marketplace.json` feed. There is no per-item API timestamp — the feed
     * is one snapshot — so this is the best "how fresh is this number" available.
     *
     * @param {string} itemHrid - Item
     * @param {number} [enhancementLevel] - Enhancement level
     * @returns {number|null} Milliseconds since epoch, or null when nothing is known
     */
    getPriceTimestamp(itemHrid, enhancementLevel = 0) {
        const patch = this.pricePatchs[`${itemHrid}:${enhancementLevel}`];
        // The same freshness test getPrice() applies, with a null snapshot
        // reading as 0: when the snapshot never loaded (a failed first fetch)
        // getPrice() serves the patch, so the patch's time is this price's
        // time — answering null there reported a price in active use as one
        // of unknown age.
        if (patch && patch.timestamp > (this.lastFetchTimestamp || 0)) {
            return patch.timestamp;
        }
        return this.lastFetchTimestamp || null;
    }

    /**
     * Get prices for multiple items
     * @param {string[]} itemHrids - Array of item HRIDs
     * @returns {Map<string, Object>} Map of HRID -> { ask, bid }
     */
    getPrices(itemHrids) {
        const prices = new Map();

        for (const hrid of itemHrids) {
            const price = this.getPrice(hrid);
            if (price) {
                prices.set(hrid, price);
            }
        }

        return prices;
    }

    /**
     * Get prices for multiple items with enhancement levels (batch optimized)
     * @param {Array<{itemHrid: string, enhancementLevel: number}>} items - Array of items with enhancement levels
     * @param {{quote?: boolean}} [options] - As in getPrice()
     * @returns {Map<string, Object>} Map of "hrid:level" -> { ask, bid }
     */
    getPricesBatch(items, options = {}) {
        const priceMap = new Map();

        for (const { itemHrid, enhancementLevel = 0 } of items) {
            const key = `${itemHrid}:${enhancementLevel}`;
            if (!priceMap.has(key)) {
                const price = this.getPrice(itemHrid, enhancementLevel, options);
                if (price) {
                    priceMap.set(key, price);
                }
            }
        }

        return priceMap;
    }

    /**
     * Check if market data is loaded
     * @returns {boolean} True if data is available
     */
    isLoaded() {
        return this.marketData !== null;
    }

    /**
     * Get age of current data in milliseconds
     * @returns {number|null} Age in ms or null if no data
     */
    getDataAge() {
        if (!this.lastFetchTimestamp) {
            return null;
        }

        return Date.now() - this.lastFetchTimestamp;
    }

    /**
     * Log an error
     * @param {string} message - Error message
     * @param {Error} error - Error object
     */
    logError(message, error) {
        const errorEntry = {
            timestamp: new Date().toISOString(),
            message,
            error: error?.message || String(error),
        };

        this.errorLog.push(errorEntry);
        console.error(`[MarketAPI] ${message}:`, error);
    }

    /**
     * Get error log
     * @returns {Array} Array of error entries
     */
    getErrors() {
        return [...this.errorLog];
    }

    /**
     * Clear error log
     */
    clearErrors() {
        this.errorLog = [];
    }

    /**
     * Update price from order book data (fresher than API)
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level
     * @param {number|null} ask - Top ask price (null if no asks)
     * @param {number|null} bid - Top bid price (null if no bids)
     * @param {number} [observedAt] - When the figure was true, if not now
     */
    updatePrice(itemHrid, enhancementLevel, ask, bid, observedAt) {
        this.updatePrices([{ itemHrid, enhancementLevel, ask, bid, observedAt }]);
    }

    /**
     * Update several prices from order book data in one go.
     *
     * One order book response carries every enhancement level of an item — up
     * to twenty-one of them — and patching each separately used to notify the
     * listeners that many times, each re-ingesting the whole price table. The
     * patches are written together and the listeners told once.
     * A patch's `timestamp` is when the price was *true*, not when it was
     * written. Order books are read live, so `Date.now()` is right for them and
     * stays the default; a third-party sighting that is fifty minutes old is
     * not, and stamping it "now" let stale data beat a genuinely fresh figure
     * and print as "as of just now". Such callers pass `observedAt`.
     * @param {Array<{itemHrid: string, enhancementLevel: number, ask: number|null,
     *   bid: number|null, observedAt?: number}>} entries
     * @param {Object} [options]
     * @param {boolean} [options.pageOrderBook] - The entries come from the page's own order-book
     *   messages. Ignored while the snapshot is live-sourced: those books are the test server's,
     *   and patching them over live prices would mix two economies in one table.
     */
    updatePrices(entries, options = {}) {
        if (!Array.isArray(entries) || entries.length === 0) {
            return;
        }
        if (options.pageOrderBook && this.liveSourced) {
            return;
        }

        const now = Date.now();
        let changed = false;
        const touched = new Set();
        const moved = new Set();
        for (const entry of entries) {
            if (!entry || !entry.itemHrid) continue;
            const key = `${entry.itemHrid}:${entry.enhancementLevel}`;
            // A sighting from the future is a clock disagreement, not fresher data
            const observed = Number.isFinite(entry.observedAt) ? Math.min(entry.observedAt, now) : now;
            // A history request may finish after a live book has already arrived.
            // Compare observation times, not the order the responses reached us.
            const existing = this.pricePatchs[key];
            if (existing?.timestamp > observed && existing.timestamp <= now) continue;
            const before = this._priceSignature(key);
            // A page book level with nothing on either side blanks a price that is held, and is not
            // stored where none is: an equipment book sends up to 21 levels, most of them empty
            const emptyLevel = options.pageOrderBook && !(entry.ask > 0) && !(entry.bid > 0);
            if (emptyLevel && (before === 'none' || before === '-|-')) continue;
            this.pricePatchs[key] = {
                a: entry.ask,
                b: entry.bid,
                timestamp: observed,
            };
            changed = true;
            touched.add(key);
            // Re-opening a book whose top has not moved only refreshes the patch's age
            if (this._priceSignature(key) !== before) moved.add(key);
        }

        if (!changed) {
            return;
        }

        if (moved.size > 0) this._recordChange({ keys: moved });

        // Save patches to storage (debounced via storage module)
        this.savePatches();

        // Notify listeners of price update, coalesced across a burst
        this.scheduleNotify({ keys: moved, touched });
    }

    /**
     * What getPrice() would answer for a `hrid:level` key, before the band clamp (which depends on
     * the raw figure alone), as a comparable string. Mirrors getPrice's own choice between a patch
     * and the snapshot, and its reading of a missing or non-positive side as absent.
     * @param {string} key - `${itemHrid}:${enhancementLevel}`
     * @returns {string}
     * @private
     */
    _priceSignature(key) {
        const side = (value) => (typeof value === 'number' && value > 0 ? String(value) : '-');
        const patch = this.pricePatchs[key];
        if (patch && patch.timestamp > this.lastFetchTimestamp) return `${side(patch.a)}|${side(patch.b)}`;
        if (!this.marketData) return 'none';
        const split = key.lastIndexOf(':');
        const priceData = this.marketData[key.slice(0, split)];
        if (!priceData || typeof priceData !== 'object') return 'none';
        const price = priceData[key.slice(split + 1)];
        if (!price) return 'none';
        return `${side(price.a)}|${side(price.b)}`;
    }

    /**
     * Whether a snapshot is older than the one this page holds.
     * @param {number} timestampSec - Its API timestamp, in seconds
     * @returns {boolean}
     * @private
     */
    _isOlderThanHeld(timestampSec) {
        return this.marketData !== null && this.lastFetchTimestamp > timestampSec * 1000;
    }

    /**
     * Put a snapshot in place, unless it is the one already held or an older one.
     * @param {Object} data - The snapshot's per-item price map
     * @param {number} timestampSec - Its API timestamp, in seconds
     * @returns {boolean} Whether the held snapshot was replaced
     * @private
     */
    _installSnapshot(data, timestampSec) {
        const at = timestampSec * 1000;
        // One API timestamp is one snapshot: re-reading it from the cache changes no price
        if (this.marketData && data && this.lastFetchTimestamp === at) return false;
        // An older copy (a lagging CDN edge, or the stored cache after a failed write) must not take
        // newer prices back. Only what this page holds is guarded; a reload starts from what is served.
        if (this._isOlderThanHeld(timestampSec)) return false;
        this.marketData = data;
        this.lastFetchTimestamp = at;
        this._recordChange({ full: true });
        // The notification that follows (often none, on the silent cache fallbacks) must say a
        // snapshot landed: a pending change that only names patched keys would let listeners that
        // skip a notification no price moved in miss it. A fetch's own notifyListeners() sends
        // this at once and clears the timer.
        this._addPendingChange({ full: true });
        this._armNotify();
        this._learnUsualPrices();
        return true;
    }

    /**
     * Log one change to the prices getPrice() returns.
     * @param {Object} change
     * @param {boolean} [change.full] - Anything may have moved (a new snapshot, a source switch)
     * @param {Set<string>} [change.keys] - The `hrid:level` keys whose price moved
     * @private
     */
    _recordChange({ full = false, keys = null } = {}) {
        this.priceVersion += 1;
        this._changeLog.push({ version: this.priceVersion, full, keys: full ? null : new Set(keys || []) });
        while (this._changeLog.length > this.CHANGE_LOG_LIMIT) {
            this._changeLogFloor = this._changeLog.shift().version;
        }
    }

    /**
     * Everything that moved after a version of priceVersion, for a reader catching up.
     *
     * Covers the market's own prices (a snapshot, a source switch, an order-book patch) and a
     * keyless scheduleNotify (a custom price edit), which reads as full. A setting is the
     * reader's own business (the net-worth cache salts on the pricing settings).
     * @param {number} version - The priceVersion the reader last saw
     * @returns {{full: boolean, keys: Set<string>, hrids: Set<string>}} `full` when a snapshot
     *   landed, the source switched, or the reader is further behind than the log reaches
     */
    changesSince(version) {
        const keys = new Set();
        const hrids = new Set();
        if (!Number.isFinite(version) || version < this._changeLogFloor || version > this.priceVersion) {
            return { full: true, keys, hrids };
        }
        for (const record of this._changeLog) {
            if (record.version <= version) continue;
            if (record.full) return { full: true, keys: new Set(), hrids: new Set() };
            for (const key of record.keys) {
                keys.add(key);
                hrids.add(key.slice(0, key.lastIndexOf(':')));
            }
        }
        return { full: false, keys, hrids };
    }

    /**
     * Start recording every `hrid:level` getPrice() is asked for, so a derived figure can be
     * dropped when one of its inputs moves. Meant for synchronous work: anything else that reads
     * a price before stop() is recorded too, which is safe (it only widens what drops the figure).
     * @returns {{keys: Set<string>, wide: boolean, stop: Function}} The recorder; `wide` is set
     *   when a memo replayed reads it never recorded (see notePriceReads)
     */
    recordPriceReads() {
        const recorder = {
            keys: new Set(),
            wide: false,
            stop: () => {
                this._readRecorders.delete(recorder);
            },
        };
        this._readRecorders.add(recorder);
        return recorder;
    }

    /**
     * Credit the active recorders with reads a memo answered without calling getPrice().
     * @param {Iterable<string>|null} keys - The reads behind the memoised figure; null when they
     *   are not known, which marks every active recorder wide
     */
    notePriceReads(keys) {
        if (this._readRecorders.size === 0) return;
        for (const recorder of this._readRecorders) {
            if (!keys) {
                recorder.wide = true;
                continue;
            }
            for (const key of keys) recorder.keys.add(key);
        }
    }

    /**
     * Notify the listeners once for a burst of price patches.
     *
     * Patches arrive in runs — an order book per enhancement level, a
     * per-listing refresh — and the listeners are not cheap (one re-ingests
     * the whole price table, another drops its production-cost caches). A
     * trailing timer folds a run into one notification; a lone patch still
     * notifies, just that much later.
     */
    scheduleNotify(change) {
        // A caller naming nothing (a custom price edit) may have moved anything, so it counts as a
        // full change in the log too: a reader keyed on priceVersion must see it
        if (!change) this._recordChange({ full: true });
        this._addPendingChange(change ?? { full: true });
        this._armNotify();
    }

    /**
     * Make sure a trailing notification is scheduled.
     * @private
     */
    _armNotify() {
        if (this._notifyTimer) {
            return;
        }
        this._notifyTimer = setTimeout(() => {
            this._notifyTimer = null;
            this.notifyListeners({ full: false });
        }, this.NOTIFY_COALESCE_MS);
    }

    /**
     * Fold a change into the one the next notification carries.
     * @param {{full?: boolean, keys?: Iterable<string>, touched?: Iterable<string>}} change
     * @private
     */
    _addPendingChange(change) {
        if (!this._pendingChange) this._pendingChange = { full: false, keys: new Set(), touched: new Set() };
        const pending = this._pendingChange;
        if (change.full) pending.full = true;
        for (const key of change.keys || []) pending.keys.add(key);
        for (const key of change.touched || []) pending.touched.add(key);
    }

    /**
     * Load price patches from storage
     */
    async loadPatches() {
        try {
            // Check migration version - clear patches if old version
            const migrationVersion = await storage.get(this.CACHE_KEY_MIGRATION, 'settings', 0);

            if (migrationVersion < this.CURRENT_MIGRATION_VERSION) {
                console.log(
                    `[MarketAPI] Migrating price patches from v${migrationVersion} to v${this.CURRENT_MIGRATION_VERSION}`
                );
                // Drop the old stored format, but keep observations made by this
                // session while the version read was pending.
                await storage.setJSON(this.CACHE_KEY_PATCHES, this.pricePatchs, 'settings');
                await storage.set(this.CACHE_KEY_MIGRATION, this.CURRENT_MIGRATION_VERSION, 'settings');
                console.log('[MarketAPI] Stored price patches migrated');
                return;
            }

            // Load patches normally
            const patches = await storage.getJSON(this.CACHE_KEY_PATCHES, 'settings', {});
            const touched = new Set();
            const moved = new Set();
            // The read may return a snapshot from before a live book arrived.
            // Merge per item so that read cannot erase newer in-memory quotes.
            const now = Date.now();
            for (const [key, patch] of Object.entries(patches || {})) {
                if (!Number.isFinite(patch?.timestamp) || patch.timestamp <= 0 || patch.timestamp > now) continue;
                const existing = this.pricePatchs[key];
                if (existing?.timestamp >= patch.timestamp && existing.timestamp <= now) continue;
                const before = this._priceSignature(key);
                this.pricePatchs[key] = patch;
                // Another tab's book, or this tab's own from before a reload
                touched.add(key);
                if (this._priceSignature(key) !== before) moved.add(key);
            }

            // Purge stale patches (older than API data)
            this.purgeStalePatches(moved);
            if (moved.size > 0) this._recordChange({ keys: moved });
            // Heard with whatever notification the caller sends next (a fetch notifies right after)
            if (touched.size > 0 || moved.size > 0) this._addPendingChange({ keys: moved, touched });
        } catch (error) {
            console.error('[MarketAPI] Failed to load price patches:', error);
        }
    }

    /**
     * Remove patches older than the current API data
     * Called after loadPatches() to clean up stale patches
     */
    purgeStalePatches(moved = null) {
        if (!this.lastFetchTimestamp) {
            return; // No API data loaded yet
        }

        let purgedCount = 0;
        const keysToDelete = [];

        for (const [key, patch] of Object.entries(this.pricePatchs)) {
            // Check for corrupted/invalid patches or stale timestamps
            if (!patch || !patch.timestamp || patch.timestamp < this.lastFetchTimestamp) {
                keysToDelete.push(key);
                purgedCount++;
            }
        }

        // Remove stale patches. A stale one is already ignored by getPrice, so this moves no price;
        // checked anyway, so a caller collecting what moved never misses one.
        for (const key of keysToDelete) {
            const before = moved ? this._priceSignature(key) : null;
            delete this.pricePatchs[key];
            if (moved && this._priceSignature(key) !== before) moved.add(key);
        }

        if (purgedCount > 0) {
            console.log(`[MarketAPI] Purged ${purgedCount} stale price patches`);
            // Save cleaned patches
            this.savePatches();
        }
    }

    /**
     * Save price patches to storage (debounced by the storage module; pending
     * writes are flushed on unload via storage.flushAll())
     */
    savePatches() {
        storage.setJSON(this.CACHE_KEY_PATCHES, this.pricePatchs, 'settings');
    }

    /**
     * Clear cache and fetch fresh market data
     * @returns {Promise<Object|null>} Fresh market data or null if failed
     */
    async clearCacheAndRefetch() {
        // A 403/429 deferral holds even for a user press; leave the cache alone so it still serves
        if (await this.getRateLimitRetryAt()) return null;

        // Force a fresh fetch. The old snapshot stays until the new one lands: a refused or failed
        // request falls back to it rather than leaving every price reader empty for the cooldown.
        // The press itself reports only fresh data, so a fallback reads as the failed refresh it is.
        const freshBefore = this._freshFetches;
        const data = await this.fetch(true, { ignoreFailureDeferral: true });
        return this._freshFetches > freshBefore ? data : null;
    }

    /**
     * Register a listener for price updates
     * @param {Function} callback - Called when prices update
     */
    on(callback) {
        this.listeners.push(callback);
    }

    /**
     * Unregister a listener
     * @param {Function} callback - The callback to remove
     */
    off(callback) {
        this.listeners = this.listeners.filter((cb) => cb !== callback);
    }

    /**
     * After a source switch, tell listeners once that fallback data of the new source is in.
     * A normal fetch or a fresh cache notifies by itself, so this only covers the fallbacks.
     * @private
     */
    _notifyAfterSwitch() {
        if (!this._switchPending) return;
        this._switchPending = false;
        this.notifyListeners();
    }

    /**
     * Notify all listeners that prices have been updated.
     *
     * Each listener is handed what changed, so one that keeps derived figures can skip work a
     * change cannot reach (see utils/price-change.js). Listeners that take no argument keep
     * working as before.
     *   - `full`: anything may have moved: a snapshot landed, the source switched, or a caller
     *     named nothing (a custom price edit). Reprice everything.
     *   - `keys` / `hrids`: otherwise, the `hrid:level` keys (and their hrids) whose getPrice()
     *     answer moved. Empty when a burst only re-confirmed prices already held.
     *   - `touched`: every patched key, moved or not, for readers of a price's age.
     * The sets are shared by every listener: read them, never change them.
     * @param {{full?: boolean}} [change] - Omitted for a full change
     */
    notifyListeners(change) {
        // A direct notification (a fetch landing) covers any patch still waiting
        // on the coalescing timer
        if (this._notifyTimer) {
            clearTimeout(this._notifyTimer);
            this._notifyTimer = null;
        }
        const pending = this._pendingChange;
        this._pendingChange = null;
        const full = !change || change.full !== false || pending?.full === true;
        const keys = full ? new Set() : new Set(pending?.keys || []);
        const hrids = new Set();
        for (const key of keys) hrids.add(key.slice(0, key.lastIndexOf(':')));
        const descriptor = {
            full,
            keys,
            hrids,
            touched: full ? new Set() : new Set(pending?.touched || []),
            version: this.priceVersion,
        };
        for (const callback of [...this.listeners]) {
            try {
                callback(descriptor);
            } catch (error) {
                console.error('[MarketAPI] Listener error:', error);
            }
        }
    }
}

const marketAPI = new MarketAPI();

export default marketAPI;
